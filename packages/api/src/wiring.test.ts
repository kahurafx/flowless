import { describe, expect, it } from "vitest";
import { kernelRegistrar } from "./kernel/registrar";
import { defineImportLoader, importLoaders, loaderFor, unregisterImportLoader } from "./kernel/import-loader-registry";
import { approvals, consumers, fileSubjects, jobs, reports, settings } from "./wiring";

// The kernel imports no module: everything below arrives through `wiring.ts`.
describe("wiring", () => {
  it("registers every module's consumers, in module order, after the kernel's", () => {
    expect(consumers.map((c) => c.name)).toEqual([
      "kernel.organization_settings",
      "gis.seed_attachment_rules",
      "tariffs.seed_defaults_on_creation",
      "tariffs.seed_defaults_on_licence",
      "accounts.record_write_off_decision",
      "accounts.apply_survey_decision",
      "accounts.record_survey_from_job",
      "accounts.record_relocation_from_job",
      "accounts.disconnect_from_job",
      "accounts.reconnect_from_job",
      "billing.correction_needed_on_reading",
      "billing.correction_needed_on_void",
      "billing.bill_on_reading",
      "metering.close_and_open_on_relocation",
      "metering.install_from_job",
      "metering.change_from_job",
      "metering.record_from_bulk_job",
      "payments.record_approved_receipt",
      "payments.cancel_approved_receipt",
      "communications.deliver_notification",
      "communications.bill_ready",
      "communications.self_read_reminder",
      "migration.release_no_baseline",
      "portal.notify_reading_outcome",
      "inventory.charge_materials_consumed",
      "inventory.custody_on_meter_installation",
      "inventory.custody_on_meter_change",
      "inventory.remove_meter_on_disconnection",
      "collections.close_request_on_job_cancel",
      "collections.apply_write_off_decision",
      "collections.apply_penalty_waiver_decision",
      "collections.apply_dispute_rebate_decision",
      "collections.dispute_inspection_finding",
      "collections.dispute_inspection_cancelled",
      "nrw.recompute_on_document_issued",
      "nrw.recompute_on_document_reversed",
      "kernel.webhooks.fan_out:payments.payment_recorded",
      "kernel.webhooks.fan_out:payments.payment_state_changed",
    ]);
  });

  it("registers Billing's per-account job", () => {
    expect(jobs.map((j) => j.type)).toContain("billing.bill_account");
  });

  it("registers Metering's delayed photo check", () => {
    expect(jobs.map((j) => j.type)).toContain("metering.check_reading_photo");
  });

  it("registers Payments' callback job", () => {
    expect(jobs.map((j) => j.type)).toContain("payments.process_callback");
    expect(jobs.map((j) => j.type)).toContain("payments.reconcile_day");
  });

  it("registers Payments' backstops: the polling job, its settings and the statement file subject", () => {
    expect(jobs.map((j) => j.type)).toContain("payments.poll_provider");
    const keys = settings.map((s) => s.key);
    expect(keys).toContain("payments.polling");
    expect(keys).toContain("payments.statement_format");
    expect(fileSubjects.map((s) => s.kind)).toContain("payment_statement");
  });

  it("registers file subjects, reports and approval kinds", () => {
    expect(fileSubjects.map((s) => s.kind)).toHaveLength(7);
    expect(fileSubjects.map((s) => s.kind)).toContain("portal_upload");
    expect(fileSubjects.map((s) => s.kind)).toContain("reading");
    expect(fileSubjects.map((s) => s.kind)).toContain("reading_attempt");
    expect(fileSubjects.map((s) => s.kind)).toContain("work_order");
    expect(reports.map((r) => r.key)).toEqual([
      "kernel.exceptions",
      "gis.recent_findings",
      "gis.condition_trend",
      "accounts.data_quality_summary",
      "accounts.data_quality_findings",
      "billing.register",
      "billing.receivables_aging",
      "billing.cycle_completeness",
      "billing.unbilled_accounts",
      "billing.estimates_share",
      "billing.revenue_cases",
      "billing.corrections",
      "metering.readings_by_outcome",
      "metering.read_streaks",
      "metering.reader_quality",
      "payments.reconciliation_summary",
      "payments.reconciliation_items",
      "collections.collector_worklist",
      "nrw.balance_by_dma",
    ]);
    expect(approvals.map((a) => a.key)).toEqual(["accounts.write_off", "accounts.connection_survey", "billing.adjustment", "billing.correction", "payments.manual_receipt", "payments.receipt_cancellation", "collections.write_off", "collections.penalty_waiver", "collections.dispute_rebate"]);
  });

  it("lists the kernel and module settings first, then each approval's policy", () => {
    const keys = settings.map((s) => s.key);
    expect(keys.slice(0, 2)).toEqual(["kernel.regional", "kernel.documents"]);
    expect(keys).toContain("tariffs.policy");
    expect(keys).toContain("billing.policy");
    expect(keys).toContain("billing.payments");
    expect(keys).toContain("billing.finalBill");
    expect(keys).toContain("metering.validation");
    expect(keys).toContain("metering.photos");
    const policies = approvals.map((a) => `approvals.${a.key}`);
    expect(keys.slice(-policies.length)).toEqual(policies);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("registers Communications' delivery: the consumer, both jobs and the delivery setting", () => {
    expect(jobs.map((j) => j.type)).toEqual(expect.arrayContaining(["communications.deliver", "communications.process_receipt", "communications.reading_reminders", "communications.run_campaign", "communications.reconcile_wallet"]));
    expect(settings.map((s) => s.key)).toContain("communications.delivery");
    expect(settings.map((s) => s.key)).toContain("communications.triggers");
    expect(settings.map((s) => s.key)).toEqual(expect.arrayContaining(["communications.wallet", "communications.reminderFee"]));
  });

  it("registers Collections' settings and daily job", () => {
    expect(settings.map((s) => s.key)).toEqual(expect.arrayContaining(["collections.rules", "collections.commitments", "collections.includeImportedArrears", "collections.reconnection", "collections.writeOff", "collections.ageing", "collections.disputes"]));
    expect(jobs.map((j) => j.type)).toContain("collections.evaluate");
    expect(jobs.map((j) => j.type)).toContain("nrw.compute");
  });

  it("registers Inventory's valuation setting", () => {
    expect(settings.map((s) => s.key)).toContain("inventory.valuation");
    expect(settings.map((s) => s.key)).toContain("inventory.consistency");
    expect(settings.map((s) => s.key)).toContain("inventory.materialCharging");
  });

  it("registers NRW's four settings", () => {
    expect(settings.map((s) => s.key)).toEqual(expect.arrayContaining(["nrw.assumedConsumption", "nrw.coverage", "nrw.lossAssumptions", "nrw.windows", "nrw.schedule"]));
  });

  it("registers Migration's pipeline: the three jobs and the batch upload subject, and a loader registry that refuses doubles", () => {
    expect(jobs.map((j) => j.type)).toEqual(expect.arrayContaining(["migration.stage", "migration.validate", "migration.commit"]));
    expect(fileSubjects.map((f) => f.kind)).toContain("import_batch");
    expect(importLoaders.map((l) => l.entity)).toEqual(expect.arrayContaining(["hierarchy", "customers", "contacts", "accounts", "service_points", "meters", "last_readings", "opening_balances", "reading_history", "invoice_history", "payment_history", "adjustment_history", "parallel_run_legacy"]));
    const real = loaderFor("opening_balances")!;
    unregisterImportLoader("opening_balances");
    const loader = defineImportLoader({ entity: "opening_balances", module: "kernel", columns: [], validate: () => ({ ok: true, mapped: {} }), commit: async () => [], rollback: async () => ({ blocked: [] }) });
    kernelRegistrar.importLoader(loader);
    expect(() => kernelRegistrar.importLoader(loader)).toThrow(/registered twice/);
    unregisterImportLoader("opening_balances");
    kernelRegistrar.importLoader(real);
  });

  it("refuses a name, key or type registered twice", () => {
    expect(() => kernelRegistrar.consumer(consumers[0]!)).toThrow(/registered twice/);
    expect(() => kernelRegistrar.fileSubject(fileSubjects[0]!)).toThrow(/registered twice/);
    expect(() => kernelRegistrar.report(reports[0]!)).toThrow(/registered twice/);
    expect(() => kernelRegistrar.approval(approvals[0]!)).toThrow(/registered twice/);
    expect(() => kernelRegistrar.setting(settings[0]!)).toThrow(/registered twice/);
  });
});
