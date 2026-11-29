# Flowless module capabilities

Written for: utility managers, clerks and testers who need to know what each Flowless module does before they test it. For the exact wording of each requirement see [requirements.md](requirements.md); for scripted acceptance steps see [uat.md](uat.md).

Each section says what the module is for, what you can do in it, where it is in the web app, what it needs and what it hands to other modules. Requirement IDs are in brackets. Modules are licensed per organization (K-04): a module that is switched off disappears from the menu and never breaks the others (NF-31).

**Not built yet:** Finance and GL (waiting on chart-of-accounts research), the legacy database connector (Q-09), procurement (I-04), the Q-02 asset CSV import and the landing page content beyond the portal sign-in.

## Contents

1. [Kernel](#1-kernel-always-on)
2. [Accounts](#2-accounts-customers-accounts-service-points)
3. [Tariffs and charge catalog](#3-tariffs-and-charge-catalog)
4. [Metering and readings](#4-metering-and-readings)
5. [Billing](#5-billing-and-the-customer-sub-ledger)
6. [Payments](#6-payments)
7. [Communications](#7-communications)
8. [Collections](#8-collections)
9. [Inventory](#9-inventory)
10. [Work Orders](#10-work-orders)
11. [GIS and Network](#11-gis-and-network)
12. [NRW (non-revenue water)](#12-nrw-non-revenue-water)
13. [Customer Portal](#13-customer-portal)
14. [Technician app (mobile)](#14-technician-app-mobile)
15. [Reporting](#15-reporting-and-exceptions)
16. [Migration](#16-data-migration)
17. [How the modules depend on each other](#17-how-modules-depend-on-each-other)

---

## 1. Kernel (always on)

**Purpose.** The shared foundation every other module sits on.

**What you can do**
- **Tenancy and isolation** (K-01, NF-01, NF-02): every record belongs to one organization and the database itself refuses to show it to anyone else.
- **Organization structure** (K-02): organization, scheme, zone, sub-zone and DMA, plus a separate route hierarchy for reading rounds. Screen: Settings → Areas.
- **People and permissions** (K-03): add staff accounts with a temporary password (no email invitation), change roles, give each a role (owner, admin, manager, accountant, clerk, cashier, technician, supervisor), add extra permissions, and restrict a person to a scheme, zone or route. Screen: Settings → Team.
- **Sign-in** (requirements §1, NF-05): organization code, then email (owners and admins) or username (other staff), then password; MFA for staff; lockout after repeated failures.
- **Licensing** (K-04): which modules an organization has. Menus and API routes follow it.
- **Approvals** (K-05): configurable approval chains with thresholds. Screen: Approvals.
- **Audit log** (K-06, NF-07): who did what, when, with before and after. Screen: Settings → Audit.
- **Notifications, files, settings, events** (K-07 to K-10): SMS and in-app notices through a template and wallet service, photo and document storage, versioned per-organization settings, and a reliable event outbox with replay.
- **Public API and webhooks** (K-11): API keys with rate limits, webhook endpoints with retry and a dead-letter list. Screens: Integrations → API keys, Webhooks.
- **Support access** (K-12): time-boxed, justified, audited access for Flowless support. Screen: Settings → Support.
- **Exceptions** (X-02, NF-24): every background failure becomes an exception with an owner and an age. Screens: Overview ("My open items"), Exceptions (summary graphs and queue).

**Needs:** nothing. **Gives others:** identity, scope, approvals, audit, events, exceptions.

---

## 2. Accounts (customers, accounts, service points)

**Purpose.** Who the customer is, what account they hold, where the connection is and what state it is in.

**What you can do**
- **Customers and contacts** (C-01): placeholder phones such as `25400000000` count as no phone. Screen: Accounts → Customers.
- **Accounts** (C-02): numbers unique per organization with a check digit and parent/child numbering such as `1008B`. Screen: Accounts.
- **Status** (C-03, C-04): commercial status (new, pending payment, active, dormant, terminated) and, separately, service status (connected or disconnected with a reason). Every change is a logged command with actor and reason. A table says which statuses are billed for which charges.
- **New connection** (C-05, C-06): enquiry, survey, application, connection invoice, payment, work order, meter installation, initial reading, activation. Activation is gated and can be automatic or by checklist. Stuck accounts raise alerts. Screen: Accounts → Applications.
- **Memberships** (C-07), **succession** (C-08), **relocation** (C-09), **change of name** (C-10): each keeps the history; balances move by paired transfer entries; the old account goes dormant with a pointer.
- **Termination** (C-11): needs a final bill and a zero or settled balance, or an approved write-off.
- **Data quality** (C-12): active metered account with no meter, no phone, no coordinates, zone equal to route, duplicate customers. Screen: Accounts → Data quality.

**Needs:** nothing. **Gives others:** account and service-point facts, gate and termination hooks that Billing, Metering, Payments and Inventory plug into.

---

## 3. Tariffs and charge catalog

**Purpose.** What things cost, and when each price applies.

**What you can do**
- **Tariffs** (T-01): increasing or decreasing block, uniform, flat rate. Versioned and effective-dated; past versions are never edited. Screen: Tariffs.
- **Categories** (T-02): domestic, institution, kiosk, commercial and so on, each with its tariff, standing charge and rent. Screen: Tariffs → Categories.
- **Effective dating** (T-03): changes start at the next billing period by default; changes inside a closed period are refused.
- **Charge catalog** (T-07): usage, recurring, fee, penalty, deposit, material, labour, transfer, adjustment; items can link to inventory items. Screen: Tariffs → Charges.
- **Invoice types** (T-08, T-09, T-10): which lines an invoice carries, payment terms, overdue policy and late-fee rules. Screen: Tariffs → Invoice types. A late-fee simulation previews a rule.
- **Tier scaling policy** (T-05): `by_period` (default) or `none` for parallel runs against legacy.

**Needs:** Accounts. **Gives others:** prices in force, invoice numbering, charge items. Every invoice line cites the tariff version used (T-04), so issued bills are never re-priced.

**Open question:** OQ-1, the rate above 300 units a month, is unanswered; bills above 300 units cannot be matched to legacy exactly.

---

## 4. Metering and readings

**Purpose.** The meter register and the trustworthy record of what each meter said.

**What you can do**
- **Meters** (M-01): model, serial, dial digits, lifecycle (procured to disposed), install, remove and replace. Customer, bulk and master meters. Screen: Metering → Meters.
- **Readings** (M-02 to M-04): append-only; the previous reading is always derived, never typed. Sources are technician, office, customer, import and estimate; estimates are never baselines. Each reading keeps time, source, reader, photo, GPS and a quality flag. Screen: Metering → Readings.
- **Validation** (M-05, M-10): negative, out-of-range, zero, rollover candidate and same-day duplicate readings raise exceptions and are not billed automatically.
- **Outcomes and dispositions** (M-06): what the technician found (read, gate locked and so on) and what Billing does about it (bill actual, estimate, hold, standing only, skip).
- **Rollover and meter change** (M-07): dial rollover is confirmed by the technician; a meter change records the old final and new initial reading together.
- **Reading rounds** (M-08, M-09): one eligibility snapshot per route drives both the reading tasks and billing; consecutive misses trigger a revisit, a customer self-read prompt and escalation. Screens: Metering → Rounds, Visits.
- **Late customer readings** (M-11), **bulk and master meters** (M-12): each DMA can have a reading schedule, one-off or repeating, that raises a reading job per due meter for an assignee (Work Orders); the completed job records the reading. Screen: Settings → Metering settings.
- **Reading disagreements**: a customer disputes a reading; staff review, accept or resolve it. Screen: Metering → Disagreements. Handovers at a change of name appear under Handovers.

**Needs:** Accounts. **Gives others:** readings, current meter, snapshots, open disagreements (Collections will not disconnect such an account).

---

## 5. Billing and the customer sub-ledger

**Purpose.** Turn readings and charges into invoices and keep an append-only double-entry ledger of what each customer owes.

**What you can do**
- **Billing cycles** (B-01 to B-04, B-15): open, reading window, validation, estimation, calculation, review, issue, deliver, completeness check, close. A cycle cannot close while any eligible account is unexplained. Closed periods are locked. Screen: Billing → Cycles.
- **Billing runs** (B-05 to B-08): each account is its own job; a failure never stops the batch and never passes silently; runs resume. Estimation policy per organization (N-month average, same month last year, last actual, fixed minimum, none).
- **Validators** (B-08): consumption without a charge, missing standing charge, outliers, status mismatch, missing tariff, lines not summing to the total. A failure holds the bill and raises an exception.
- **True-up** (B-10): when an actual follows estimates, a visible line removes the estimates already billed; the word "true-up" appears only when that line exists.
- **Corrections** (B-11, B-13, B-14): issued invoices are frozen. Use a credit note, debit note, or a re-bill (void plus replacement, linked). Credit and debit notes go through an approval. Customer text is plain language, with the calculation attached for staff.
- **Disconnection and reconnection** (B-09, B-12): one command with a mandatory final reading, posting the closing bill and turn-off fee once. A reconnection that finds the dial moved raises a suspected illegal consumption case.
- **Revenue cases** (B-19): illegal consumption, terminated but consuming, unbilled accounts, back-billing. Screen: Billing → Cases.
- **Statements and balance** (B-17, I-2): the running balance is always computed from entries.
- **Money** (B-18): integer minor units, rounded once per line.

**Needs:** Accounts and Tariffs (licensing); it reads Metering for readings. **Gives others:** invoices, balance, statement, payment posting, final bill, one-off charges (Inventory), document-issued events (Communications).

**Reference:** [billing-engine.html](billing-engine.html) and requirements section 6 (scenarios S-1 to S-10).

---

## 6. Payments

**Purpose.** Receive money from every channel, match it to an account and post it, without ever losing or doubling a payment.

**What you can do**
- **Channels** (P-01): M-Pesa (C2B and STK push), bank statement file, card, cash, cheque, bulk receipts.
- **Raw events** (P-02): stored unchanged and de-duplicated by provider reference; a repeat callback is recorded as a duplicate and never posted twice.
- **Matching** (P-03): by account number only. Phone or name candidates are shown to staff and never applied automatically.
- **Allocation** (P-04): oldest invoice first, then arrears, remainder kept as customer credit.
- **States** (P-05): initiated, pending, received, matched, unmatched, allocated, reconciled, failed, reversed, duplicate, all in one queue. Screen: Payments.
- **Suspense** (P-06): unmatched payments wait for staff resolution. Screen: Payments → Suspense.
- **Backstops** (P-07): status polling, statement import (Payments → Statements) and customer claims by transaction code (Payments → Claims).
- **Reconciliation** (P-08): a daily three-way check of provider, Flowless and ledger with named exception types. Screen: Payments → Reconciliation.
- **Manual receipts** (P-09, P-10): need channel and reference; cancellation and large receipts go through approval; receipt numbers are issued and the payer is notified by SMS when Communications is on. Screen: Payments → Receipts.
- **Provider setup** (P-11): each organization keeps its own paybill, till and bank credentials, encrypted. Screen: Settings → Payments → Providers.

**Needs:** Accounts (Billing optional; without it a matched payment waits). **Gives others:** `ingestPayment`, `claimPayment`, pending-claim reads (Collections), payment events.

**Caution:** the provider adapters have been tested only against fakes, never a live M-Pesa, bank or card sandbox.

---

## 7. Communications

**Purpose.** Send customers the right message once, track whether it arrived, and handle the ones who cannot be reached.

**What you can do**
- **Messages** (N-01, N-02): one per invoice, channel and purpose (no duplicates); states queued, submitted, delivered, failed; provider delivery receipts plus a polling backstop and capped retries. Screen: Communications.
- **Templates** (N-07): per key, language and channel; bill and reading-reminder triggers. Screen: Communications → Templates.
- **Campaigns** (N-03): expected, generated, sent and delivered counts and the list of accounts with no message. Screen: Communications → Campaigns.
- **Fallback queue** (N-04): accounts with no or placeholder phone are never submitted; they go to portal, email, print list or technician delivery. Screen: Communications → Fallback.
- **Opt-outs** (N-07): honoured and lifted, never deleted. Screen: Communications → Opt-outs.
- **SMS wallet** (N-05): top-ups and costs; the balance is computed from the ledger; low-balance alerts. Screen: Communications → Wallet.
- **Provider setup**: Africa's Talking, with a fake provider for development. Screen: Settings → Communications → Providers.

**Needs:** nothing enforced (it is most useful with Accounts). **Not built:** the reading-reminder fee (published but Billing does not charge it).

---

## 8. Collections

**Purpose.** Get overdue money in, fairly, and make sure nobody who should be protected is disconnected.

**What you can do**
- **Ageing** (D-06): debtors by bucket, zone, category and collector. Screen: Collections → Ageing.
- **Collection rules and tasks** (D-01): staged rules by days overdue and balance raise tasks for collectors; runs are recorded. Screens: Collections → Tasks, Task runs.
- **Commitments** (D-02): single promise or installments. A missed installment moves the commitment to defaulted; one in good standing keeps the account off the disconnection list. Screen: Collections → Commitments.
- **Disconnection list** (D-02, D-03): excludes accounts with a commitment in good standing, an open dispute, an open reading disagreement or a pending payment claim, and shows why. Creates a work order, or an office action when Work Orders is off. Screen: Collections → Disconnection.
- **Disputes and rebates** (D-04): a case linked to an inspection work order; a rebate needs accountant then manager approval and posts as a typed credit. Screen: Collections → Disputes.
- **Write-offs and waivers** (D-05): by reason code and approval. Screen: Collections → Write-offs.
- **Final bills** and **requests** screens track pending final bills and incoming requests.

**Needs:** Accounts, Billing. Work Orders, Communications, Payments and Metering are optional.

---

## 9. Inventory

**Purpose.** Know what stock and which meters you hold and who has them, and charge customers for materials used.

**What you can do**
- **Items and stores** (I-01): consumables, fittings and tools; quantity or serial tracking; reorder levels with an owner who answers a low-stock exception. Screens: Inventory, Stores, Stock.
- **Movements** (I-01): receipts, adjustments, transfers, issues to a crew or person, returns, consumption and write-offs, all insert-only. Screen: Inventory → Movements.
- **Valuation** (I-01): stock value from the movement log. Screen: Inventory → Valuation.
- **Serial meters** (I-01, I-02): each meter's custody trail from store to installation and back. Screen: Inventory → Serials.
- **Work-order materials** (I-02, I-03): issue and return against a job; removing a meter returns it to store; a nightly check across service status, physical state and meter location raises exceptions.
- **Customer charges** (I-05): materials used on a job become a customer charge when Billing is on. Screen: Inventory → Charges.

**Needs:** nothing enforced. Work Orders and Billing are optional. **Not built:** procurement (I-04).

---

## 10. Work Orders

**Purpose.** Plan and track field jobs and collect evidence that they were done.

**What you can do**
- **Job types** (W-01): reading, disconnection, reconnection, meter installation, meter change, repair, leak, inspection, survey.
- **Assign and schedule** (W-02): by route or crew, with supervisor, priority and SLA. Screens: Work orders, Crews.
- **Execute** (W-02): offline-first on the phone, with photo and GPS evidence; finishing checks the evidence and capture form for the job type.
- **Review** (W-02): a reviewer approves, returns or finalizes. Screen: Work orders → Reviews.
- **Bulk jobs**: preview and create for nodes, structures or pipes, and a DMA picker limited to your scope. Screen: Work orders → Bulk.
- **Events** (W-03): completion publishes events such as meter installed or service disconnected for Accounts, Inventory and Billing.

**Needs:** Work Orders or GIS licensed to use the screens. Each job can carry a map branch so field edits are reviewed before they reach the main network.

---

## 11. GIS and Network

**Purpose.** A versioned map of the water network, with traces and field edits that are reviewed before going live.

**What you can do**
- **Network assets** (G-01): nodes, structures, pipes, connections, DMAs and tiers. Screens: Map → Assets, DMAs, Tiers.
- **Map** (G-03): full-screen, light and dark, basemaps, floating popups, layers panel. Deep link `/map?asset=<id>` flies to an asset and opens its popup.
- **Traces**: upstream, downstream, isolation, subnetwork and DMA membership.
- **Versioning and branches**: every edit supersedes a version; edits happen on a branch (a work order's or a technician's own), conflicts are shown, deletes can be restored, and a branch is posted to main all or nothing. Screen: Map → Reconcile.
- **GPS of service points** (G-02) and missing-coordinate lists.

**Needs:** nothing enforced. Works with or without Work Orders.

---

## 12. NRW (non-revenue water)

**Purpose.** Show how much water entering a DMA is not paid for, and why.

**What you can do**
- **DMA water balance** (R-01): bulk-meter inflow against billed consumption for matching read windows, stored as an append-only run per DMA. States: `ok`, `low_coverage` (not enough of the DMA is covered by actual bills or assumed use) and `incomplete` (a missing input, never a silent zero). Screen: NRW, NRW → DMA.
- **Assumed consumption** for unmetered accounts, by tariff category (Settings → NRW).
- **Loss components** (R-02): apparent and real losses where data exists, with assumptions and an owner schedule.
- **Exceptions** for an open bulk-reading problem or a balance that cannot be computed.
- A daily job refreshes balances; a report and export are available.

**Needs:** Metering. Billing and Tariffs improve the result but are optional.

**Status:** built and acceptance-tested, but never browser-checked.

---

## 13. Customer Portal

**Purpose.** Let customers help themselves, branded per organization.

**What you can do** (customer-facing, at `/portal/<organization code>`)
- **Sign in** (U-01): phone plus a one-time code; or a **claim code** when the phone is missing or unreachable. Customers are not staff users.
- **Bills, statements, print** and **payment history**; **pay** by M-Pesa STK push; **claim a payment** by transaction code. (Card payments are out of scope for now.)
- **Submit a reading** and **dispute a reading** within the dispute window.
- **Complaints**: raise, attach photos, track. Staff handle them under Complaints.
- **Staff side**: Portal admin (customer sign-in identities, enable or disable) and Settings → Portal.

**Needs:** Accounts. The portal reads Billing, Payments and Metering only through their published functions and only for the signed-in customer's accounts.

---

## 14. Technician app (mobile)

**Purpose.** Field work that survives no signal.

**What you can do** (Expo app; tabs Home, Map, +, Assets, Review for those who can post, Profile)
- Take tasks, record readings with outcome, photo and GPS, and capture assets, all stored on the phone first.
- Sync later through a queue of idempotent calls, so a dropped connection or a kill mid-sync never duplicates anything (U-02, NF-14, NF-41).
- See job, map, capture and review screens; review and post map branches (needs `gis:post`).

**Needs:** a development build (MapLibre is native) and an S3 bucket for photos.
**Status:** never run on a real phone through a day offline.

---

## 15. Reporting and exceptions

**Purpose.** Operate from queues, report from read models.

**What you can do**
- **Exception queues** (X-02): unbilled accounts, reading exceptions, unmatched payments, undelivered messages, stale activations, stuck commitments and more, each with owner and age. The summary shows charts for your role and scope; clicking one opens the queue filtered. Screens: Exceptions, Overview.
- **Reports** (X-01, X-03, X-04): parameterized reports over tenant-scoped read models, exportable to CSV and Excel. Screen: Reports.
- **Scope**: every report and export respects the viewer's scheme, zone or route limits.

---

## 16. Data migration

**Purpose.** Bring a legacy utility's data in safely and prove it matches.

**What you can do**
- **Import** (Q-01, Q-02): CSV, Excel or zipped CSV with templates and column mapping; upload, stage, validate with an error report, dry run, chunked commit, and rollback by batch. Screen: Migration, Migration → Templates.
- **Order and tiers** (Q-03, Q-04): hierarchy, tariffs and categories, customers, accounts, service points, meters, last readings, opening balances, then history. Tier A is balances plus last reading, B is 12 to 24 months, C is everything.
- **Idempotent** (Q-07): importing twice creates nothing the second time.
- **History without side effects** (Q-05): migrated history keeps original dates, runs no billing and sends no notifications.
- **Reconciliation gate** (Q-06): each account must reconcile to the legacy closing balance; a difference can only be accepted as an explicit legacy-variance line, with a reason. Sign-off is refused until all are reconciled. Screen: Migration → Reconciliation.
- **NO_BASELINE** (Q-08): an active metered account without a trusted last reading is held. Screen: Migration → Baseline.
- **Parallel run** (Q-10): compare counts, balances and last-cycle billing with legacy within a tolerance. Screen: Migration → Parallel run.

**Not built:** the read-only legacy database connector (Q-09); imports are files only.

---

## 17. How modules depend on each other

| Module | Needs (enforced when licensing) | Uses if licensed |
| --- | --- | --- |
| Accounts | nothing | Billing, Metering, Inventory (activation gates) |
| Tariffs | Accounts | Inventory (charge items) |
| Metering | Accounts | Work Orders |
| Billing | Accounts, Tariffs | Metering (readings), Communications, Payments |
| Payments | Accounts | Billing (posting), Communications (receipts) |
| Communications | nothing | Billing, Metering (triggers) |
| Collections | Accounts, Billing | Work Orders, Communications, Payments, Metering |
| Inventory | nothing | Work Orders, Billing, Metering |
| Work Orders | nothing | GIS, Inventory |
| GIS | nothing | Work Orders |
| NRW | Metering | Billing, Tariffs |
| Portal | Accounts | Billing, Payments, Metering, Communications |
| Migration | nothing | the loaders each licensed module registers |

The "Needs" column is `MODULE_REQUIRES` in `packages/shared-types/src/modules.ts`; the licensing screen refuses a set that breaks it. The "Uses" column is how the modules cooperate in code. If this table and the code disagree, the code wins.
