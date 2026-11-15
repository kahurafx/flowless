import { exceptionsReport } from "./kernel/exception-report";
import { hierarchyLoader } from "./kernel/hierarchy-import";
import { kernelRegistrar } from "./kernel/registrar";
import { reports } from "./kernel/report-registry";
import { WorkRegistry } from "./kernel/work";
import { register as registerAccounts, registerKernel as registerAccountsKernel } from "./modules/accounts";
import { register as registerGis, registerKernel as registerGisKernel } from "./modules/gis";
import { registerKernel as registerBillingKernel } from "./modules/billing";
import { registerKernel as registerCommunicationsKernel } from "./modules/communications";
import { registerKernel as registerCollectionsKernel } from "./modules/collections";
import { registerKernel as registerInventoryKernel } from "./modules/inventory";
import { registerKernel as registerMigrationKernel } from "./modules/migration";
import { registerKernel as registerPortalKernel } from "./modules/portal";
import { registerKernel as registerMeteringKernel } from "./modules/metering";
import { registerKernel as registerNrwKernel } from "./modules/nrw";
import { paymentRecorded, paymentStateChanged, registerKernel as registerPaymentsKernel } from "./modules/payments";
import { registerKernel as registerTariffsKernel } from "./modules/tariffs";
import { register as registerWorkOrders, registerKernel as registerWorkOrdersKernel } from "./modules/work-orders";

/**
 * The composition root: where modules plug into the kernel, so the kernel imports no module
 * and modules never import each other (NF-30). Each module exports `register(work)` (its
 * adapters on the Work Registry's ports, when it has any) and `registerKernel(kernel)` (its
 * consumers, settings, approval kinds, reports, file subjects and jobs for the kernel's
 * registries) from its `index.ts`; both are called here when the module ships. Order matters
 * where a registry is ordered: consumers run in this order, and settings are listed in it.
 *
 * Every entry point (`index.ts`, `root.ts`) imports this file, which runs once on first
 * import. Read the registries (`consumers`, `reports`, ...) from here or from the package
 * index, never from the kernel registry files directly, so they are always fully wired.
 */
const wired = globalThis as { __flowlessWork?: WorkRegistry };

function wire(): WorkRegistry {
  const registry = new WorkRegistry();

  registerWorkOrders(registry);
  registerGis(registry);
  registerAccounts(registry);

  kernelRegistrar.report(exceptionsReport);
  kernelRegistrar.importLoader(hierarchyLoader);
  registerWorkOrdersKernel(kernelRegistrar);
  registerGisKernel(kernelRegistrar);
  registerTariffsKernel(kernelRegistrar);
  registerAccountsKernel(kernelRegistrar);
  registerBillingKernel(kernelRegistrar);
  registerMeteringKernel(kernelRegistrar);
  registerPaymentsKernel(kernelRegistrar);
  registerCommunicationsKernel(kernelRegistrar);
  registerMigrationKernel(kernelRegistrar);
  registerPortalKernel(kernelRegistrar);
  registerInventoryKernel(kernelRegistrar);
  registerCollectionsKernel(kernelRegistrar);
  registerNrwKernel(kernelRegistrar);
  // Webhooks (K-11): the events organizations may subscribe to. Payments publishes them; it knows nothing of webhooks.
  kernelRegistrar.publicEvent(paymentRecorded, "payments", "Payment recorded");
  kernelRegistrar.publicEvent(paymentStateChanged, "payments", "Payment state changed");
  return registry;
}

/**
 * Wire once per process. Next's dev server (HMR) can evaluate this file again after an edit
 * while the registry modules keep their contents, and every registry rejects a duplicate, so
 * a second run would throw "registered twice". The work registry is kept on `globalThis` for
 * that case. If the registries were reset along with this file (they are empty), wire afresh.
 */
export const work: WorkRegistry =
  wired.__flowlessWork && reports.length > 0 ? wired.__flowlessWork : (wired.__flowlessWork = wire());

export { approvals } from "./kernel/approval-registry";
export { settings } from "./kernel/config-registry";
export { consumers } from "./kernel/consumers";
export { fileSubjects } from "./kernel/file-subject-registry";
export { jobs } from "./kernel/job-registry";
export { reports } from "./kernel/report-registry";
