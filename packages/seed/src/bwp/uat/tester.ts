// The last writer: gives the exceptions the tester follows an owner, and lists the records for every scenario
// that needs no data of its own, or whose steps the tester performs.
import { REASONS } from "../history-plan";
import { billOf } from "../scenarios-plan";
import type { Uat } from "./shared";

/** Which unowned exceptions get an owner (by type, and a word of the title where a type has several). */
const OWNERS: readonly { type: string; title?: string; owner: string }[] = [
  { type: "JOB_FAILURE", title: "UAT-USD-001", owner: "muthoni" },
  { type: "UNMATCHED_PAYMENT", title: "UAT-CHQ-001", owner: "muthoni" },
  { type: "WALLET_LOW_BALANCE", owner: "mumbi" },
  { type: "READING_DISAGREEMENT", owner: "kimani" },
];

async function assignOwners(uat: Uat): Promise<void> {
  const { ctx } = uat;
  const open = await ctx.api.exceptions.list({ view: "active", ownerUserId: null, limit: 500 });
  for (const { type, title, owner } of OWNERS) {
    const ownerUserId = ctx.userIds.get(owner);
    if (!ownerUserId) throw new Error(`BWP UAT data: no staff user ${owner}`);
    for (const row of open.filter((r) => r.type === type && (!title || r.title.includes(title)))) {
      await ctx.api.exceptions.assign({ id: row.id, ownerUserId });
    }
  }
}

export async function seedTester(uat: Uat): Promise<void> {
  const { picks, sheet, history, source } = uat;
  await assignOwners(uat);

  const { plan } = source;
  const routeOf = (number: string) => {
    const name = plan.accounts.find((a) => a.number === number)?.route;
    return plan.routes.find((r) => r.name === name)?.routeCode ?? "?";
  };
  const on = (number: string) => `account ${number} (${routeOf(number)})`;
  const child = plan.accounts.find((a) => a.parent);
  const kiosk = [...history.excluded].find(([, reason]) => reason === REASONS.kiosk)?.[0];
  const six = billOf(history, 6);
  const owner = "mumbi@bwp.test";
  const { metering, accounts, tester } = picks;
  const { add } = sheet;

  add("U-001", owner, "Organization code bwp");
  add("U-002", "kamande", "Wrong password five times (further attempts are blocked for a while)");
  add("U-003", "wairimu", "The menu of a clerk");
  add(["U-004", "U-005"], "wambui", "Limited to zone Z-01; then try /settings/team");
  add(["U-006", "U-009", "U-010"], owner, "Any page");
  add("U-007", owner, "My open items: the low SMS wallet exception, among others");
  add("U-008", owner, "Exceptions: reading, payment, message and stock items from the seed");
  add("U-020", owner, "Scheme BIB, zones Z-01 to Z-12, DMA-01 to DMA-03, routes R-01 to R-12");
  add(["U-021", "U-022"], owner, "Add your own staff user, then limit them to one zone");

  add("U-102", "wairimu", "For the customer you make in U-101");
  add("U-103", "wairimu", child ? `An imported family to compare: parent ${child.parent}, child ${child.number}` : "Open a parent and a child");
  add("U-104", "wairimu; invoicing and approval as gathoni", "A new application for the customer of U-101");
  add(["U-105", "U-106"], "gathoni to activate, kimani to install", `Pending payment ${on(accounts.testerNewMeter)}; spare meters BWP-SPARE-001 to 003 (one not installed)`);
  add("U-107", "gathoni", `Active ${on(accounts.testerStatus)}`);
  add("U-108", "gathoni", `Active ${on(accounts.testerChangeName)}`);
  add("U-109", "gathoni", `Active ${on(accounts.testerSuccession)}`);
  add("U-110", "gathoni", `Active ${on(accounts.testerRelocation)}`);

  add(["U-200", "U-201", "U-202", "U-203", "U-204", "U-205", "U-206"], owner, "Tariffs: the domestic block tariff (revised from 2026-10-01); August to October are closed periods");
  add("U-207", "wairimu, then kimani and muthoni", `Record last reading + 301 on ${on(tester.overBand)}, approve it, bill November`);

  add("U-301", "wairimu", `A normal reading on ${on(metering.testerNormal)}`);
  add("U-302", "wairimu", `A reading below the last one on ${on(metering.testerLower)}`);
  add("U-303", "wairimu", `Two readings on the same day on ${on(metering.testerDuplicate)}`);
  add("U-304", "wairimu, then kimani", `Zero use in September and October: accounts ${history.scenarios.zero_two.join(", ")}`);
  add(["U-305", "U-306"], "wairimu, then kimani", `4-dial meter last read 9985: ${on(plan.rolloverAccount)}`);
  add("U-307", "wairimu", `An estimate, then an actual, on ${on(metering.testerEstimate)}`);
  add("U-308", "kimani", `Void a reading on ${on(metering.testerVoid)}`);
  add("U-309", "mwaura or wairimu", `An outcome on ${on(metering.testerOutcome)}; the photo needs the S3 settings`);
  add("U-310", "kimani", "Any route round for November (nothing is read yet)");

  const kept = [...new Set([tester.overBand, tester.twoUnits, ...(kiosk ? [kiosk] : [])].map(routeOf))].sort();
  add(["U-400", "U-401", "U-402"], "muthoni", `The November 2026 cycle of any route except ${kept.join(", ")} (kept for U-207, U-405 and U-1601: record their readings before running those cycles)`);
  if (six) add("U-404", "muthoni", `Account ${six.number}, bill for ${six.month} (6 units). The total includes meter rent: see packages/seed/CLAUDE.md`);
  add("U-405", "wairimu, then muthoni", `Record last reading + 2 on ${on(tester.twoUnits)} and bill November. The total includes meter rent`);
  add("U-406", "muthoni", `Estimated in September and trued up in October: accounts ${history.scenarios.estimate_september.join(", ")}. Estimated in October: ${history.scenarios.estimate_october.join(", ")}`);

  add(["U-1000", "U-1002", "U-1003", "U-1004", "U-1005", "U-1006"], "mwaura", "The seeded jobs and any account; photos need the S3 settings");
  add("U-1001", "kimani or waithaka", "The Review tab");
  add(["U-1105", "U-1108", "U-1113"], "Customer", "The demo customer of U-1101; see packages/seed/CLAUDE.md for the limits of U-1105 and U-1108");

  add(["U-1200", "U-1201"], "muthoni", "Reports over three months of bills and payments");
  add("U-1202", "wambui", "Reports as a cashier limited to Z-01");
  add("U-1203", "gathoni", "The exception queue: owned and unowned items");
  add("U-1300", "wangeci", "Migration templates");
  add(["U-1400", "U-1401", "U-1402"], owner, "Create a key (the token of the seeded 'UAT read-only key' was not kept)");
  add(["U-1403", "U-1404"], owner, "Endpoint https://uat.invalid/hooks/bwp: its deliveries fail once the worker runs");
  add(["U-1500", "U-1501", "U-1502"], "otieno@kilima.test (code kilima)", "Needs pnpm db:seed as well; copy a BWP account address first");
  add("U-1503", "engineer", "There is no licensing screen: licences are set by Flowless only");
  add("U-1600", "engineer", "Start the worker: a held message and the webhook deliveries are waiting");
  add("U-1601", "wairimu, then muthoni", kiosk ? `Read kiosk ${on(kiosk)} and run its route's November cycle: usage billing does not price a flat-rate tariff` : "No kiosk account in this selection");
  add("U-1603", "muthoni", `Any posted ledger line, for example on ${on(accounts.testerStatus)}`);
  add(["U-903", "U-904", "U-905", "U-906", "U-907", "U-908", "U-909", "U-910", "U-950", "U-951", "U-952", "U-953", "U-954", "U-955", "U-1007"], "-", "Not seeded: the map, network, bulk meters and NRW are step 6");
}
