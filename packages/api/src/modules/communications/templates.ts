import type { Transaction } from "@flowless/db";
import { template, templateVersion } from "@flowless/db/schema/communications";
import { MESSAGE_CHANNELS, MESSAGE_PURPOSES, TEMPLATE_LANGUAGES, type MessagePurpose } from "@flowless/shared-types";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { UserActionEnv } from "../../kernel/action-env";
import { hasMalformedPlaceholder, placeholdersOf, renderTemplate, smsSegments } from "./render";

/*
 * Template management (N-07). A template is one message text per key, language and channel with
 * `{{placeholder}}` fields. Every save is a new version: the row in `template` is the version in
 * force and `template_version` keeps each saved state (append-only). Messages keep the text they
 * were rendered with, so changing a template never changes what was sent. Keys the platform sends
 * (bill ready, payment receipt, reading reminder) have a catalogue entry that fixes the placeholders
 * they are given, so a typo is refused when saved rather than found when a customer is messaged.
 * Any other key is free-form (campaigns).
 */

export interface CatalogEntry {
  key: string;
  label: string;
  purpose: MessagePurpose;
  /** Field name -> sample value used by previews. */
  placeholders: Record<string, string>;
  defaults: Record<(typeof TEMPLATE_LANGUAGES)[number], string>;
  /**
   * The default text is sent while the organization has saved none, so a new notice works for
   * organizations that seeded their templates before it existed. Staff notices only: what a
   * customer is sent stays the organization's choice.
   */
  builtIn?: boolean;
}

export const BILL_TEMPLATE = "billing.invoice_issued";
export const RECEIPT_TEMPLATE = "payments.receipt";
export const READING_REMINDER_TEMPLATE = "metering.reading_reminder";

/** A job was given to a staff member (W-02). Sent by Work Orders through `notify()`. */
export const JOB_ASSIGNED_TEMPLATE = "work_orders.assigned";

/** The customer portal's one-time sign-in code (Phase 9). Sent by the portal through `notify()`; Communications only renders and delivers it. */
export const PORTAL_OTP_TEMPLATE = "portal.otp";

export const CATALOG: readonly CatalogEntry[] = [
  {
    key: JOB_ASSIGNED_TEMPLATE,
    label: "Staff: job assigned",
    purpose: "alert",
    builtIn: true,
    placeholders: { code: "WO-000123", title: "Repair leak on Kahawa Road" },
    defaults: {
      en: "Job {{code}} is assigned to you: {{title}}",
      sw: "Umepewa kazi {{code}}: {{title}}",
    },
  },
  {
    key: PORTAL_OTP_TEMPLATE,
    label: "Portal sign-in code",
    purpose: "alert",
    placeholders: { code: "482913", minutes: "10" },
    defaults: {
      en: "Your water portal code is {{code}}. It expires in {{minutes}} minutes. Do not share it.",
      sw: "Nambari yako ya kuingia ni {{code}}. Inaisha baada ya dakika {{minutes}}. Usimpe mtu.",
    },
  },
  {
    key: "portal.reading_received",
    label: "Portal: reading received",
    purpose: "alert",
    placeholders: { reference: "RD-7K2M9P", accountNumber: "MJ-00123", value: "1043" },
    defaults: {
      en: "We received your meter reading {{value}} for account {{accountNumber}}. Reference {{reference}}. We will message you the result.",
      sw: "Tumepokea usomaji wako wa mita {{value}} wa akaunti {{accountNumber}}. Kumbukumbu {{reference}}. Tutakutumia matokeo.",
    },
  },
  {
    key: "portal.reading_confirmed",
    label: "Portal: reading checked, meter reader's kept",
    purpose: "alert",
    placeholders: { reference: "RD-7K2M9P", reason: "The meter was read with a photo on the day" },
    defaults: {
      en: "Reading {{reference}}: we checked and kept the meter reader's reading. {{reason}}",
      sw: "Usomaji {{reference}}: tumekagua na kuendelea na usomaji wa msomaji wa mita. {{reason}}",
    },
  },
  {
    key: "portal.reading_corrected",
    label: "Portal: reading checked, customer's used",
    purpose: "alert",
    placeholders: { reference: "RD-7K2M9P", value: "1043", reason: "Your photo shows the dial clearly" },
    defaults: {
      en: "Reading {{reference}}: we checked and used your reading {{value}}. If your bill was affected it will be corrected. {{reason}}",
      sw: "Usomaji {{reference}}: tumekagua na kutumia usomaji wako {{value}}. Ikiwa bili yako iliathirika itarekebishwa. {{reason}}",
    },
  },
  {
    key: "portal.complaint_update",
    label: "Portal: complaint update",
    purpose: "alert",
    placeholders: { reference: "CP-7K2M9P", status: "resolved", message: "We repaired the leak." },
    defaults: {
      en: "Complaint {{reference}} is now {{status}}. {{message}}",
      sw: "Malalamiko {{reference}} sasa yako {{status}}. {{message}}",
    },
  },
  {
    key: BILL_TEMPLATE,
    label: "Bill ready",
    purpose: "invoice",
    placeholders: { name: "Wanjiru Kamau", accountNumber: "MJ-00123", invoiceNumber: "INV-000042", amount: "1,250.00", currency: "KES", dueDate: "2026-12-05" },
    defaults: {
      en: "Dear {{name}}, your water bill {{invoiceNumber}} for account {{accountNumber}} is {{currency}} {{amount}}, due {{dueDate}}. Thank you.",
      sw: "Mpendwa {{name}}, bili yako ya maji {{invoiceNumber}} ya akaunti {{accountNumber}} ni {{currency}} {{amount}}, inadaiwa {{dueDate}}. Asante.",
    },
  },
  {
    key: RECEIPT_TEMPLATE,
    label: "Payment receipt",
    purpose: "receipt",
    placeholders: { number: "RCT-000017", amount: "1,250.00", currency: "KES", reference: "SGH7K2LM9P" },
    defaults: {
      en: "We received your payment of {{currency}} {{amount}}. Receipt {{number}}, reference {{reference}}. Thank you.",
      sw: "Tumepokea malipo yako ya {{currency}} {{amount}}. Risiti {{number}}, kumbukumbu {{reference}}. Asante.",
    },
  },
  {
    key: READING_REMINDER_TEMPLATE,
    label: "Reading reminder",
    purpose: "reading_request",
    placeholders: { name: "Wanjiru Kamau", accountNumber: "MJ-00123" },
    defaults: {
      en: "Dear {{name}}, it is time to read your water meter for account {{accountNumber}}. Please send us your reading.",
      sw: "Mpendwa {{name}}, ni wakati wa kusoma mita yako ya maji, akaunti {{accountNumber}}. Tafadhali tutumie usomaji wako.",
    },
  },
  // Collections (Phase 10 N4, D-01): the stage actions `reminder` and `final_notice` send these through notify().
  {
    key: "collections.reminder",
    label: "Overdue reminder",
    purpose: "reminder",
    placeholders: { name: "Wanjiru Kamau", accountNumber: "MJ-00123", amount: "1250.00", currency: "KES", daysOverdue: "9" },
    defaults: {
      en: "Dear {{name}}, account {{accountNumber}} has {{currency}} {{amount}} overdue for {{daysOverdue}} days. Please pay to avoid disconnection.",
      sw: "Mpendwa {{name}}, akaunti {{accountNumber}} ina deni la {{currency}} {{amount}} la siku {{daysOverdue}}. Tafadhali lipa ili kuepuka kukatiwa maji.",
    },
  },
  {
    key: "collections.final_notice",
    label: "Final notice before disconnection",
    purpose: "disconnection_notice",
    placeholders: { name: "Wanjiru Kamau", accountNumber: "MJ-00123", amount: "1250.00", currency: "KES", daysOverdue: "25" },
    defaults: {
      en: "FINAL NOTICE: {{name}}, account {{accountNumber}} owes {{currency}} {{amount}}, overdue {{daysOverdue}} days. Pay now or your supply will be disconnected.",
      sw: "TAHADHARI YA MWISHO: {{name}}, akaunti {{accountNumber}} inadaiwa {{currency}} {{amount}}, siku {{daysOverdue}}. Lipa sasa au maji yako yatakatwa.",
    },
  },
  // Collections (Phase 10 N5, D-03): sent after a disconnection or reconnection is applied.
  {
    key: "collections.disconnection_executed",
    label: "Supply disconnected",
    purpose: "disconnection_notice",
    placeholders: { name: "Wanjiru Kamau", accountNumber: "MJ-00123", currency: "KES" },
    defaults: {
      en: "Dear {{name}}, the water supply for account {{accountNumber}} has been disconnected for non-payment. Pay your arrears to have it restored.",
      sw: "Mpendwa {{name}}, maji ya akaunti {{accountNumber}} yamekatwa kwa kutolipa deni. Lipa deni lako ili yarudishwe.",
    },
  },
  {
    key: "collections.reconnection_done",
    label: "Supply reconnected",
    purpose: "alert",
    placeholders: { name: "Wanjiru Kamau", accountNumber: "MJ-00123", currency: "KES" },
    defaults: {
      en: "Dear {{name}}, the water supply for account {{accountNumber}} has been reconnected. Thank you.",
      sw: "Mpendwa {{name}}, maji ya akaunti {{accountNumber}} yamerudishwa. Asante.",
    },
  },
];

export const catalogEntry = (key: string) => CATALOG.find((c) => c.key === key);

const language = z.enum(TEMPLATE_LANGUAGES);
const channel = z.enum(MESSAGE_CHANNELS);

export const saveTemplateInput = z.object({
  key: z.string().trim().min(1).max(100),
  language,
  channel: channel.default("sms"),
  purpose: z.enum(MESSAGE_PURPOSES).optional(),
  subject: z.string().trim().max(200).nullish(),
  body: z.string().trim().min(1).max(1000),
  active: z.boolean().default(true),
  /** 0 to create; otherwise the version being replaced (CONFLICT when someone saved since). */
  expectedVersion: z.number().int().min(0),
  note: z.string().trim().max(500).default(""),
});
export type SaveTemplateInput = z.infer<typeof saveTemplateInput>;

/** What is wrong with a body for a key, or []. Pure. */
export function templateProblems(key: string, body: string): string[] {
  const problems: string[] = [];
  if (hasMalformedPlaceholder(body)) problems.push("A placeholder is not closed; write fields as {{name}}");
  const entry = catalogEntry(key);
  if (entry) {
    const unknown = placeholdersOf(body).filter((p) => !(p in entry.placeholders));
    if (unknown.length) problems.push(`Unknown placeholder${unknown.length > 1 ? "s" : ""} for ${entry.label}: ${unknown.join(", ")}. Available: ${Object.keys(entry.placeholders).join(", ")}`);
  }
  return problems;
}

export interface Preview {
  text: string | null;
  missing: string[];
  problems: string[];
  characters: number;
  segments: number;
  encoding: "gsm7" | "ucs2";
}

/** Renders a body with sample data (the catalogue's, overridden by `data`) so staff see what a customer would get. */
export function previewTemplate(key: string, body: string, data: Record<string, unknown> = {}): Preview {
  const problems = templateProblems(key, body);
  const rendered = renderTemplate(body, { ...(catalogEntry(key)?.placeholders ?? {}), ...data });
  const text = "text" in rendered ? rendered.text : null;
  return { text, missing: "missing" in rendered ? rendered.missing : [], problems, ...smsSegments(text ?? body) };
}

export async function listTemplates(tx: Transaction) {
  return tx.select().from(template).orderBy(asc(template.key), asc(template.language), asc(template.channel));
}

export async function templateVersions(tx: Transaction, templateId: string) {
  return tx.select().from(templateVersion).where(eq(templateVersion.templateId, templateId)).orderBy(desc(templateVersion.version));
}

/** Creates a template (expectedVersion 0) or saves a new version of it. A save that changes nothing writes nothing. */
export async function saveTemplate(env: UserActionEnv, input: SaveTemplateInput) {
  const { tx, organizationId } = env;
  const problems = templateProblems(input.key, input.body);
  if (problems.length) throw new TRPCError({ code: "BAD_REQUEST", message: problems.join(". ") });
  const purpose = input.purpose ?? catalogEntry(input.key)?.purpose ?? "other";
  const [current] = await tx
    .select()
    .from(template)
    .where(and(eq(template.key, input.key), eq(template.language, input.language), eq(template.channel, input.channel)))
    .for("update");

  if (!current) {
    if (input.expectedVersion !== 0) throw new TRPCError({ code: "CONFLICT", message: "This template no longer exists" });
    const [row] = await tx
      .insert(template)
      .values({ organizationId, key: input.key, language: input.language, channel: input.channel, purpose, subject: input.subject ?? null, body: input.body, active: input.active })
      .returning();
    await recordVersion(env, row!, input.note);
    await env.audit({ action: "communications.template_save", subjectType: "template", subjectId: row!.id, after: { key: row!.key, language: row!.language, version: 1, active: row!.active } });
    return row!;
  }
  if (current.version !== input.expectedVersion) throw new TRPCError({ code: "CONFLICT", message: `This template is at version ${current.version}; reload it` });
  const unchanged = current.body === input.body && current.active === input.active && current.purpose === purpose && (current.subject ?? null) === (input.subject ?? null);
  if (unchanged) return current;
  const [row] = await tx
    .update(template)
    .set({ purpose, subject: input.subject ?? null, body: input.body, active: input.active, version: current.version + 1, updatedAt: new Date() })
    .where(eq(template.id, current.id))
    .returning();
  await recordVersion(env, row!, input.note);
  await env.audit({
    action: "communications.template_save",
    subjectType: "template",
    subjectId: row!.id,
    before: { version: current.version, body: current.body, active: current.active },
    after: { version: row!.version, body: row!.body, active: row!.active },
  });
  return row!;
}

async function recordVersion(env: UserActionEnv, row: typeof template.$inferSelect, note: string) {
  await env.tx.insert(templateVersion).values({
    organizationId: env.organizationId,
    templateId: row.id,
    version: row.version,
    subject: row.subject,
    body: row.body,
    purpose: row.purpose,
    active: row.active,
    note,
    createdByUserId: env.actor.userId,
  });
}

/** Writes the catalogue's default texts in every language that has none yet; never overwrites. Returns how many were created. */
export async function seedDefaultTemplates(env: UserActionEnv): Promise<number> {
  let created = 0;
  for (const entry of CATALOG) {
    for (const lang of TEMPLATE_LANGUAGES) {
      const [existing] = await env.tx.select({ id: template.id }).from(template).where(and(eq(template.key, entry.key), eq(template.language, lang), eq(template.channel, "sms")));
      if (existing) continue;
      await saveTemplate(env, { key: entry.key, language: lang, channel: "sms", purpose: entry.purpose, body: entry.defaults[lang], active: true, expectedVersion: 0, note: "Default text" });
      created += 1;
    }
  }
  return created;
}
