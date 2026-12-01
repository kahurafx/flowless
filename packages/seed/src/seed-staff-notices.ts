// Dev data for job assignment notices (K-07, W-02, N-07), for MAJISAFI, after Communications. Written through the real
// API as the owner: obviously fake phone numbers for the technician and the supervisor, assignment SMS switched on (the
// product's default stays off), and one job for the technician whose SMS the fake provider takes and reports delivered.
// Jobs the later seeds give the technician queue their own SMS. Without a usable fake provider only the numbers are
// written, so nothing is queued that cannot be sent. A number or a saved setting is left as it is.
import { createCaller, jobs, receiveSmsCallback, runJobs } from "@flowless/api";
import type { Database } from "@flowless/db";

type Api = ReturnType<typeof createCaller>;

export interface StaffNoticesSeedContext {
  /** The owner. */
  api: Api;
  db: Database;
  /** Delivers outbox events as the worker would. */
  drain: () => Promise<unknown>;
  technicianId: string | null;
  supervisorId: string | null;
  /** The Communications seed set up its provider (licensed, and the credentials key is there). */
  smsReady: boolean;
}

export interface StaffNoticesSeedOutcome {
  /** Numbers saved by this run. */
  phones: number;
  smsOn: boolean;
  /** The technician's assignment messages the provider has reported delivered. */
  delivered: number;
}

const JOB_TITLE = "Dev seed: check the chlorine dosing at Ruiru Hill Reservoir";

async function settle(cx: StaffNoticesSeedContext) {
  for (let i = 0; i < 20; i += 1) {
    await cx.drain();
    if ((await runJobs(cx.db, jobs, { batch: 20 })).claimed === 0) break;
  }
  await cx.drain();
}

export async function seedStaffNotices(cx: StaffNoticesSeedContext): Promise<StaffNoticesSeedOutcome> {
  const { api, technicianId } = cx;
  const outcome: StaffNoticesSeedOutcome = { phones: 0, smsOn: false, delivered: 0 };

  /* ---------- phone numbers (before SMS is on, so no notice finds a member without one) ---------- */
  const saved = new Set((await api.access.phones()).map((p) => p.userId));
  for (const [userId, phone] of [[technicianId, "0700 000 901"], [cx.supervisorId, "0700 000 902"]] as const) {
    if (!userId || saved.has(userId)) continue;
    await api.access.setPhone({ userId, phone });
    outcome.phones += 1;
  }

  const licensed = await api.entitlements.list();
  if (!cx.smsReady || !technicianId || !licensed.includes("work-orders")) return outcome;
  // A developer who set up a real provider is not sent demonstration messages.
  if ((await api.communications.providers.list()).some((p) => p.enabled && p.provider !== "fake")) {
    console.warn("Staff notices seed: another SMS provider is enabled, so assignment SMS was left as it is");
    return outcome;
  }

  /* ---------- assignment SMS on, once: a later choice to switch it off stays ---------- */
  const setting = (await api.config.list()).find((s) => s.key === "work-orders.notifications");
  if (!setting) return outcome;
  if (setting.latestVersion === 0) {
    await api.config.set({ key: setting.key, value: { inApp: true, sms: true }, expectedVersion: 0, reason: "Dev seed: also tell people by SMS" });
    outcome.smsOn = true;
  } else outcome.smsOn = (setting.value as { sms?: boolean }).sms === true;
  if (!outcome.smsOn) return outcome;

  /* ---------- one job, its SMS sent and reported delivered ---------- */
  if (!(await api.workOrders.list({ limit: 200 })).some((j) => j.title === JOB_TITLE)) {
    await api.workOrders.create({ kind: "inspection", title: JOB_TITLE, assigneeId: technicianId });
  }
  const notices = async () => (await api.communications.messages.list({ limit: 200 })).filter((m) => m.recipientUserId === technicianId && m.templateKey === "work_orders.assigned");
  if (!(await notices()).some((m) => m.status === "delivered")) {
    await settle(cx);
    const sent = (await notices()).filter((m) => m.provider === "fake" && m.status === "submitted" && m.providerReference);
    if (sent.length > 0) {
      // A fresh secret is the only way to learn a callback token (dev only, as in the Communications seed). Never printed.
      const { callbackToken } = await api.communications.providers.rotateCallbackSecret({ provider: "fake", reason: "Dev seed: needed a callback token" });
      for (const m of sent) {
        const answered = await receiveSmsCallback(cx.db, { provider: "fake", token: callbackToken, kind: "delivery", rawBody: JSON.stringify({ id: m.providerReference, status: "delivered" }), headers: {} });
        if (answered.status !== 200) throw new Error(`The seed's delivery report for a staff message was refused (${answered.status})`);
      }
      await settle(cx);
    }
  }
  outcome.delivered = (await notices()).filter((m) => m.status === "delivered").length;
  return outcome;
}
