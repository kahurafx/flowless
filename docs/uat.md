# Flowless user acceptance test (UAT) script

Written for: utility staff who will accept the system (managers, accountants, clerks, cashiers, supervisors, technicians) and the person running the session. It needs no knowledge of the code. What each module does is in [module-capabilities.md](module-capabilities.md); the engineering test tracks (load, security, restore drills) are in [test-plan.md](test-plan.md). This script is the business walk-through that decides "does it do what we asked for".

## 1. Before you start

**Environment.** Run on a scratch copy, never on live data: `pnpm bootstrap`, then `pnpm dev` (web and worker). Open the web app. Write down the commit (`git log -1 --oneline`) at the top of your results sheet.

**Pre-flight (the person running the session).** `pnpm lint && pnpm check-types && pnpm test` pass on `main`. Docker is running. If any of these fail, stop: do not test on red.

**Who you sign in as.** Organization code `majisafi`, password `flowless-dev-password` for everyone.

| Persona | Sign-in | What they should be able to do |
| --- | --- | --- |
| Owner (Wanjiru) | email `wanjiru@majisafi.test` | everything |
| Clerk (Baraka) | username `baraka` | accounts, readings, daily office work |
| Cashier (Achieng) | username `achieng` | payments, limited to Kahawa West |
| Technician (Juma) | username `juma` | field jobs, readings, on the phone |
| Supervisor (Njeri) | username `njeri` | assigns and reviews jobs and readings |
| Portal customer | phone number printed by `pnpm db:seed`; the code is in the Communications message list | the customer portal at `/portal/majisafi` |
| Second organization | code `kilima`, email `otieno@kilima.test` | only for the isolation checks in section 19 |

**How to record a result.** For every step put **P** (pass), **F** (fail), **B** (blocked) or **N** (not applicable) and, for any F, a screenshot and a one-line note of what you expected and saw. Use this severity: **S1** wrong money, data leak or lost data; **S2** a feature you cannot use, or a failure nobody was told about; **S3** wrong but you can work around it; **S4** cosmetic.

**What "pass" means.** A scenario passes only if every "Expect" line is true. The round is accepted when no S1 or S2 remains open (or the owner has accepted it in writing on the sign-off sheet at the end).

MAJISAFI has no login for storekeeper, collector, accountant, manager or migration lead. The organization `bwp` (Bibirioni Water Project, `pnpm db:seed:bwp`, same password) has one for each: manager `gathoni`, accountant `muthoni`, collector `njoki`, storekeeper `gitonga`, migration lead `wangeci`, plus owner `mumbi@bwp.test`, admin `nyambura@bwp.test` (both by email), clerk `wairimu`, cashiers `kariuki` and `wambui` (`wambui` is limited to zone Z-01 and `njoki` to zone Z-02), supervisor `kimani`, GIS engineer `waithaka`, technician `mwaura` and member `kamande`. It holds 1,200 accounts on 12 routes imported from the project's legacy balances file (needed to seed it: see packages/seed/CLAUDE.md), with opening balances at 31 July 2026, tariffs (the revised domestic tariff from 1 October 2026) and made-up phones, meters and map points, and made-up history for August to October 2026: monthly readings, bills dated the 28th, M-Pesa, cash and bank payments up to 18 November, and closed periods (for U-415). November is unread and unbilled: read and bill it live (U-400 to U-402). The seed needs `DATABASE_ADMIN_URL`, `PAYMENT_CREDENTIALS_KEY` and `COMMUNICATIONS_CREDENTIALS_KEY`, takes about 8 minutes the first time (stop `pnpm dev` while it runs) and prints the account numbers to use for U-305 (4-dial meter), U-1306 (no baseline), zero, high and estimated use (U-304, U-406) and each kind of payer. Or use the owner, or add a user with that role (U-021). Write down which organization and user you used.

**Running the scenarios on BWP.** The same seed then prepares the data for the scenarios below (payments in each state, approvals waiting, messages, collections, stock, jobs, portal customers, migration and parallel-run batches) and also needs `COMMUNICATIONS_CREDENTIALS_KEY`. Open `packages/seed/data/bwp/uat-records.md`, written by the seed: for each scenario id it names who to sign in as and which account or record to use. Where it differs from the Persona or the expected figure in a row below (the BWP staff and tariff differ from MAJISAFI), follow it; the scenarios BWP cannot pass are listed in packages/seed/CLAUDE.md. For the map (U-903 to U-910, U-1007) it adds a made-up network around the scheme's centre, DMA boundaries and job branches to reconcile, posted by the GIS engineer `waithaka` (the supervisor has no map posting, also for U-1001); U-907 runs on that network. For water balances (U-950 to U-955), `DMA-01` plays the part of DMA-KW1: it is `ok` for October, `DMA-02` is `low_coverage` for 1 to 17 November and `DMA-03` is `incomplete` for October. A record is used up once you act on it: for a clean round, seed a fresh database.

Account numbers: the seed creates several accounts; use the ones the screens show (Accounts list) and note the number you used in your sheet. Where a step says "an active metered account", pick any.

---

## 2. Sign-in and the shell (Kernel)

Requirements: K-01, K-03, K-04, NF-05, NF-40, X-02.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-001 | Owner | Go to sign-in. Enter code `majisafi`, the owner email, the password. | You land on the Overview. A sidebar with grouped sections is shown. |
| U-002 | Owner | Sign out. Sign in with a wrong password five times in a row. | Each failure gives a clear message, no hint about which part was wrong. After repeated failures further attempts are blocked for a while. |
| U-003 | Clerk | Sign in as `baraka`. Look at the menu. | Only the areas a clerk may use appear. No Settings → Team, no Integrations. |
| U-004 | Cashier | Sign in as `achieng`. Open Payments and Accounts. | You see only Kahawa West accounts and payments. |
| U-005 | Cashier | Type the address of a page you may not use (for example `/settings/team`). | A clear "not allowed" explanation, not a blank page. |
| U-006 | Owner | Open every sidebar group, use the back control, then use the command palette to jump to a page inside a group. | The right group opens, the current page is marked, nothing is unreachable. |
| U-007 | Owner | On the Overview find "My open items". | Items assigned to you appear, oldest first. |
| U-008 | Owner | Open Exceptions. Click a bar or slice in a chart. | The queue opens already filtered to what you clicked. Resolve one item: counts update. |
| U-009 | Owner | Open Settings → Audit. Find the sign-ins you just made and a recent change. | Each shows who, what, when, and for changes the before and after. |
| U-010 | Owner | Phone width test: shrink the browser to about 360 px wide. Open Overview, Accounts, Payments. | No sideways scrolling; buttons are still reachable. |

---

## 3. People, areas and approvals (Kernel)

Requirements: K-02, K-03, K-05, K-06.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-020 | Owner | Settings → Areas. Look at the schemes, zones, DMAs and routes. | The hierarchy matches what the seed describes (Kahawa West, DMAs, Route 7). |
| U-021 | Owner | Settings → Team → Add staff user: a name, a username, a temporary password and the role Clerk. Open the new person and tick one extra permission. Then use Change role to make them a Cashier, and back to Clerk. Open your own entry. | The account appears at once (no email is sent); the permission shows against the person and stays through the role changes. Choosing Administrator or Owner asks for an email. You cannot change your own role or grant a permission you do not hold. Settings → Audit shows the new member and each role change under your name, with no password. |
| U-022 | Owner | On the same person, under Coverage, limit them to one zone and save. Sign out, then sign in with code `majisafi`, their username and the temporary password. | They see only that zone's data everywhere (Accounts, Payments, Reports). |
| U-023 | Owner | Approvals. Open one pending request and approve it; open another and reject it with a reason. | The decision is recorded with your name and reason; the requester sees the outcome. |
| U-024 | Clerk | Ask for an approval you may start but not decide (for example a credit note, see U-063). Try to decide it yourself. | You cannot approve your own request. |

---

## 4. Customers and accounts (Accounts)

Requirements: C-01 to C-12.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-100 | Clerk | Accounts → Customers. Search by name, then by phone. | Results filter quickly; a customer whose phone is `25400000000` shows as having no phone. |
| U-101 | Clerk | Create a new customer with one contact. | Saved; the customer page shows the contact. Saving the same national ID again warns of a duplicate. |
| U-102 | Clerk | Accounts → New: open an account for that customer. | The account gets a number with a check digit; status is NEW. |
| U-103 | Clerk | Open a parent account and add a child (suffix numbering like `1008B`). | The child number follows the parent; both show their link. |
| U-104 | Clerk | Accounts → Applications → New. Run a connection application: survey, approve, invoice, mark paid. | Each stage moves forward and is logged with who and when. The new-connection invoice carries its fee lines. |
| U-105 | Clerk | Try to activate the account before the meter is installed and the first reading taken. | Activation is refused and the page says which gate is missing. |
| U-106 | Supervisor | Complete the installation and the initial reading, then check the account. | The account becomes ACTIVE (automatically or by checklist, per settings). |
| U-107 | Clerk | On an active account change the service status to DISCONNECTED with a reason, then back to CONNECTED. | Both changes appear in the account history with reason and actor. |
| U-108 | Clerk | Change of name on an active account with an effective date. | The old holder keeps the earlier period; a closing reading is requested; the new holder is shown from the date. |
| U-109 | Clerk | Succession: replace a holder with a successor on a new account number. | The old account is DORMANT and points to the new one; the balance moves by paired entries and is not counted as revenue or collection. |
| U-110 | Clerk | Relocation on the same account. | A relocation request tracks survey, closing the old connection and installing at the new point; zone and route are re-derived. |
| U-111 | Clerk | Terminate an account that still owes money. | Refused until a final bill is issued and the balance is zero, settled or written off by approval. |
| U-112 | Clerk | Accounts → Data quality. | Lists accounts with no meter, no phone, no coordinates, zone equal to route and duplicate customers; fixing one removes it from the list. |

---

## 5. Tariffs and charges (Tariffs)

Requirements: T-01 to T-10.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-200 | Manager or owner | Tariffs. Open the domestic tariff. | You see versions with dates and bands: 0–6, 7–20, 21–50, 51–100, 101–300. The one in force today is marked. |
| U-201 | Owner | Add a new version effective next month. | It is saved as a future version; the current one is unchanged. |
| U-202 | Owner | Try to date a change inside a closed billing period. | Refused with an explanation. |
| U-203 | Owner | Tariffs → Categories. Assign a tariff to a category. | The assignment shows its start date. |
| U-204 | Owner | Tariffs → Charges. Add a fee item, then a new amount version. | Old amounts remain visible by date. |
| U-205 | Owner | Tariffs → Invoice types. Open the new-connection type. | Lines, payment terms, overdue rule and late-fee rule are shown. An unpaid connection invoice does not lead to disconnection. |
| U-206 | Owner | Run the late-fee simulation with a balance and days overdue. | The fee, rate and cap shown match the rule. |
| U-207 | Owner | Note the open question OQ-1. Bill an account for more than 300 units. | The system flags unconfirmed bands. Record that this needs the real rate. |

---

## 6. Meters and readings (Metering)

Requirements: M-01 to M-12.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-300 | Clerk | Metering → Meters. Register a new meter, then install it at a service point. | The meter goes in stock, then installed; the history shows both moves. |
| U-301 | Clerk | Enter a normal reading for an active account. | Saved; "previous reading" is shown and you could not type it. Consumption is the difference. |
| U-302 | Clerk | Enter a reading lower than the last one. | Refused or flagged as negative, not billed, an exception is created. |
| U-303 | Clerk | Enter two readings on the same day for one meter. | The second is flagged as a duplicate. |
| U-304 | Clerk, then supervisor | On a meter last read at least three days ago, enter that same dial value three times (the streak, 3 by default), oldest first, each dated a later day than the reading before it, none in the future. As the supervisor, open Exceptions, View all exceptions, the "Meter check" row, then Raise job, check the filled-in form and save. | Each reading is accepted but flagged; the streak opens a meter-check exception and no job by itself. With Work Orders licensed, Raise job opens an Inspection job filled in with the meter, account, service point and place; the saved job's source reads "Zero-consumption exception" and its details name the exception. Without Work Orders, or without permission to assign jobs, there is no button. |
| U-305 | Clerk | On a 4-dial meter enter 9990 then 0015. | Offered as a rollover candidate (25 units) and waits for confirmation. |
| U-306 | Supervisor | Confirm the rollover. | The reading becomes 25 units. |
| U-307 | Clerk | Record an estimate. Then enter the next actual. | The estimate is shown as an estimate and was never used as the baseline. |
| U-308 | Supervisor | Void a wrong reading. | It stays visible as voided; the previous reading and consumption recalculate. |
| U-309 | Technician or clerk | Record an outcome such as "gate locked" with a photo. | The outcome is saved; the account follows the organization's disposition (hold, estimate, skip). |
| U-310 | Supervisor | Metering → Rounds. Open a route round. | The tasks match the accounts eligible on the snapshot date; the same accounts will be billed. |
| U-311 | Supervisor | Metering → Visits. Find an account missed several times. | A revisit and a customer self-read prompt were raised. |
| U-312 | Supervisor | Replace a meter on an installed account. | One action records the old final and the new initial reading; both appear in history. |
| U-313 | Supervisor | Metering → Disagreements. Open one and resolve it. | The decision, reason and who decided are recorded. |

### Scheduled bulk meter readings

Requirements: M-12, W-01, W-02, W-03. `pnpm dev` (web and worker) must be running: the worker raises the jobs. On MAJISAFI the seed has already set DMA Kahawa West 1 to **Repeating, every 1 day**, assigned to Juma, and raised a job for each of its two bulk meters (`BULK-KW1-IN`, `BULK-KW1-OUT`). DMA Githurai 1 has no reading jobs: leave it so, because its overdue reading and incomplete balance are used in section 13. On BWP set up your own schedules (owner `mumbi`, technician `mwaura`, supervisor `kimani`) and run these after U-950 to U-954: start with DMA-01, do U-320 on DMA-02, then use the jobs of DMA-01, DMA-02 and DMA-03 together. **Plan for several days:** U-316 to U-319 and U-321 use seven jobs, a meter has at most one open job, and a daily schedule raises its next one on a later day. MAJISAFI gives two jobs a day (about four days), BWP three once all three DMAs are on a daily schedule. Unless a step says otherwise, enter a dial that follows on from the last one in Metering → Readings (about a day's use for each day since).

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-314 | Owner | Settings → Metering settings → Bulk meter schedules. Look at, or add, a schedule: DMA, Reading jobs (Off, One-off, Repeating), Every (days), From, Until, Assign jobs to. Set Repeating, every 1 day, From today, assign the technician and save. | The assignee list offers only staff who carry out or assign jobs and whose coverage includes the DMA. Within a minute of saving, each bulk meter of the DMA that is due has one open job (with a daily schedule, a meter already read today is due tomorrow). A DMA set to Off gets none. A saved change appears in the setting's history. |
| U-315 | Technician | Sign in as the assignee and open Work orders (or the phone's job list). Open a "Read bulk meter" job. | Its source is "Bulk meter schedule", its description names the DMA and the date due, and it is due at the end of the day it was raised. There is one open job per meter, never two. With the default settings the assignee also has a notice under the bell that opens the job (see U-911 to U-915). |
| U-316 | Technician | On the web, Finish job: keep "Close it", result Done, enter the dial, allow location, finish. Then open Metering → Readings. | The job is completed. Within a few seconds a technician reading by that person appears for the meter, dated when the job was finished. Without a dial, or without location, finishing is refused. No new job is raised the same day; a repeating schedule raises the next one on its next date. |
| U-317 | Technician, then supervisor | On the phone, with the network off, finish another reading job: result Done, dial, GPS, "Ask a supervisor to check it" on. Turn the network on. The supervisor approves it under Work orders → Reviews. | The job syncs once and waits for review. No reading exists until it is approved; then one reading appears, dated when the phone finished the job. |
| U-318 | Technician, then supervisor | Finish a reading job with result "Not read" (web or phone) or "Partly done, no reading" (web only); the phone asks for a note. Have the supervisor cancel another. | No dial is asked, a warning says the reading is skipped, and the job and the lists show those words (never "No fault found"). No reading is recorded. That date's reading is skipped: no new job the same day, a repeating schedule raises again on its next date and a one-off never does. (To come back to a job later, use "Couldn't finish" on the phone or Put on hold on the web: the job stays open.) |
| U-319 | Technician, then manager | Leave a reading job unfinished past its due time (until the next day). Open Exceptions. Press Run now on NRW for that DMA and look again. Then finish the job and press Run now again. | The job shows as overdue and no second job is raised. "Work order overdue" is owned by the assignee. "Bulk reading overdue" for the meter appears too (after NRW's daily check or Run now; owner as set in Settings, NRW), so one missed reading shows twice. Finishing the job resolves the first; the second resolves at the next daily check or Run now after the reading is recorded. |
| U-320 | Owner | Use a DMA whose bulk meters have had no job today and are due (BWP: DMA-02, before it has a schedule; on MAJISAFI there is none, so finish or cancel both of the day's jobs, limit the technician, and look for the exception the next day instead of saving a new schedule). Save a Repeating schedule for it, every 1 day, assigned to the technician, From tomorrow. In Settings → Team limit the technician to a route only (or to an area that does not hold the DMA). Reopen the schedule, change From to today and save. Wait a minute and open Exceptions. Then restore the technician's coverage and wait a minute. | The form marks the assignee "(not eligible)" and warns, but saves. No job is raised; "Bulk reading job not raised" appears once (not once a minute), owned by whoever saved the schedule. After the coverage is restored it resolves and the job is raised. Put the coverage back before going on. |
| U-321 | Technician, then supervisor | Finish one reading job with a dial lower than the last, without ticking rollover. On another, enter more digits than the meter's dial (the seeded bulk meters have 8), on the web and on the phone; on the phone also with the network off, after one sync with it on. Then correct the dial and finish. | The low dial is saved as a reading that waits for review in Metering → Readings; finishing does not warn of it. The impossible dial is refused before the job is finished, naming the meter's serial and digit count, and the job stays open; the corrected dial is accepted. The phone also offers "The meter here is not <serial>": only with that switched on is the wide dial sent, and then no reading is recorded, the job stays completed, that date is skipped and "Meter job not applied" is raised for the person who finished it (record the reading in Metering → Readings). The same happens, with no refusal, when the phone never learned the meter (not synced online since the job arrived) or the meter was changed after the job was raised. |

---

## 7. Billing (Billing)

Requirements: B-01 to B-19, section 6 scenarios.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-400 | Accountant | Billing → Cycles. Open or create a cycle. | You see the stages from open to close and the count of eligible accounts. |
| U-401 | Accountant | Run the cycle. | Each account is billed, billed on estimate, put under an exception, or excluded with a reason. Nothing is silent. |
| U-402 | Accountant | Try to close the cycle while some accounts are unexplained. | Refused, listing the unexplained accounts. |
| U-403 | Accountant | Open an issued invoice. | Lines add up to the total. The standing charge is a separate line. The tariff version used is shown. |
| U-404 | Accountant | Verify scenario S-1: a 6-unit bill. | 6 × 82.50 + 150 = 645.00. |
| U-405 | Accountant | Verify scenario S-2: 2 units after the October 2026 tariff. | 2 × 95.00 + 150 = 340.00. |
| U-406 | Accountant | Verify scenario S-4: an actual after an estimate. | The bill has a visible "less estimate already billed" line, and the total over the months equals what monthly actual reading would have cost. A negative total is issued as a credit note. |
| U-407 | Accountant | Request a credit note on an invoice. | It goes to approval; after approval the note is issued and cites the request. |
| U-408 | Accountant | Try to edit an issued invoice. | There is no edit. Only credit note, debit note, void or re-bill. |
| U-409 | Accountant | Re-bill an invoice. | The original is voided and a replacement is linked to it; the customer text is in plain language and the calculation is attached. |
| U-410 | Accountant | Account statement. | The running balance after each line equals the sum of earlier debits minus credits; paired items can be collapsed. |
| U-411 | Clerk | Try to bill a DISCONNECTED account. | No usage bill is produced. Only the final bill is allowed. |
| U-412 | Supervisor | Disconnect an account with a final reading. | One closing bill with consumption, that month's standing charge and one turn-off fee. Doing it twice does not duplicate the fee (S-10). |
| U-413 | Supervisor | Reconnect with a dial that has moved. | A suspected illegal consumption case is opened. |
| U-414 | Accountant | Billing → Cases. Open a case and resolve it. | The decision and the back-billing amount are recorded. |
| U-415 | Owner | Period lock: add a tariff version dated inside a closed period. Then record a meter reading dated in a closed period. | The tariff version is refused. The reading is accepted and flagged `CLOSED_PERIOD`; nothing already billed changes. A correction-needed exception asks for the correction (for a customer's own reading, only once a reviewer approves it), which goes in the current period as a document pointing at the original. |

---

## 8. Payments (Payments)

Requirements: P-01 to P-11.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-500 | Cashier | Payments. Open the queue. | You see payments in several states (received, matched, allocated, unmatched, reversed). |
| U-501 | Cashier | Open a matched payment. | The account, allocation by oldest invoice first, and the receipt number are shown. |
| U-502 | Cashier | Record a manual cash receipt. | A channel and a reference are required. A receipt number is issued and the account balance drops. |
| U-503 | Cashier | Record a very large manual receipt. | It goes to approval before it posts. |
| U-504 | Cashier | Send the same M-Pesa reference twice (use the developer test callback). | The second is marked duplicate and not posted. |
| U-505 | Cashier | Send a payment with a wrong account number. | It goes to Suspense. Candidates by phone or name are shown but not applied. |
| U-506 | Accountant | Payments → Suspense. Resolve the payment to the right account. | It posts and leaves the queue; who resolved it is recorded. |
| U-507 | Cashier | Pay more than the amount due. | Oldest invoices are paid first and the rest is held as customer credit. |
| U-508 | Accountant | Payments → Claims. Review a customer claim. | You can accept or reject with a reason. |
| U-509 | Accountant | Payments → Statements. Upload a bank statement file. | Rows are matched or put in suspense; running it again creates nothing new. |
| U-510 | Accountant | Payments → Reconciliation. Open the latest run. | Differences are listed by type (missed callback, missing at provider, amount mismatch, duplicate, fees). |
| U-511 | Accountant | Cancel a receipt. | It goes to approval; after approval the payment is reversed, not deleted. |
| U-512 | Owner | Settings → Payments → Providers. | Credentials are masked and cannot be read back once saved. |
| U-513 | Cashier | Compare a payer's phone to what the SMS receipt says (Communications → messages). | A receipt SMS exists for the payer, or is skipped if Communications is off. |

---

## 9. Messages (Communications)

Requirements: N-01 to N-07.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-600 | Clerk | Communications. Open the list. | Messages in delivered, failed, held and queued states are visible, with the reason for a failure. |
| U-601 | Clerk | Open a failed message and ask for a resend. | One new attempt, within the attempt cap; no duplicate for the same invoice and purpose. |
| U-602 | Clerk | Communications → Fallback. | Accounts with no or placeholder phone are here with a route (portal, email, print, technician); none was sent an SMS. |
| U-603 | Manager | Communications → Templates. Edit one and preview it. | The change applies to new messages only. |
| U-604 | Manager | Communications → Campaigns. Open the bill-message campaign. | Expected, generated, sent and delivered counts are shown, with the list of accounts that have no message. |
| U-605 | Manager | Communications → Opt-outs. Add and lift one. | A customer who opted out gets no message; lifting restores it. Nothing is deleted. |
| U-606 | Manager | Communications → Wallet. | The balance equals top-ups minus costs, shown with the ledger. A low balance alert appears when under the limit. |
| U-607 | Owner | Settings → Communications → Providers. | The provider and its callback address are shown; secrets are masked. |

---

## 10. Collections and disputes (Collections)

Requirements: D-01 to D-06.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-700 | Manager | Collections → Ageing. | Debtors by bucket; switch the view by zone, category and collector. Totals equal the account balances. |
| U-701 | Manager | Collections → Tasks. Open a task. | It names the stage, amount, days overdue and the collector; you can assign, start, note and complete it. |
| U-702 | Manager | Collections → Task runs. | The last run shows what it raised and any account it skipped. |
| U-703 | Collector | Collections → Commitments. Open one in good standing and one defaulted. | The first is protected from disconnection; the second shows the first missed installment. |
| U-704 | Manager | Collections → Disconnection. | The list explains why each protected account is off (commitment, dispute, open reading disagreement, pending payment claim). |
| U-705 | Manager | Raise a disconnection from the list. | A work order is created (or an office action if Work Orders is off). |
| U-706 | Collector | Collections → Disputes → New. Open a dispute for an account. | An inspection job is linked; the account drops off the disconnection list. |
| U-707 | Accountant | Approve a rebate, then have the manager approve it. | Two approvals are needed in order; the rebate posts as a typed credit. |
| U-708 | Accountant | Collections → Write-offs. Request a write-off with a reason. | It waits for approval; nothing posts until approved. |
| U-709 | Manager | Collections → Final bills. | Pending final bills are listed with their accounts. |

---

## 11. Inventory (Inventory)

Requirements: I-01 to I-05.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-800 | Storekeeper | Inventory → Stores and Stock. | Quantities per store and per holder; items under their reorder level are flagged. |
| U-801 | Storekeeper | Receive stock with a unit cost. | The quantity and the valuation rise. |
| U-802 | Storekeeper | Transfer stock between two stores. | The totals are unchanged; both stores update. |
| U-803 | Storekeeper | Issue stock to a crew, then return part of it. | The crew's custody and the store move the same amounts. |
| U-804 | Storekeeper | Try to issue more than is in the store. | Refused. |
| U-805 | Storekeeper | Write off damaged stock. | A reason is required. |
| U-806 | Storekeeper | Inventory → Serials. Follow one meter. | The history shows store, issue, install, removal and return, each with who and when. |
| U-807 | Supervisor | Finish a work order that used pipe. | The material is charged to the job and appears under Inventory → Charges, then on the customer's account if Billing is on. |
| U-808 | Storekeeper | Inventory → Valuation. | Total value equals quantity times cost across items. |
| U-809 | Storekeeper | Find the low-stock exception. | It names an owner and age and clears after a receipt. |

---

## 12. Work orders and the map (Work Orders, GIS)

Requirements: W-01 to W-03, G-01 to G-03.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-900 | Supervisor | Work orders → New. Raise a leak repair, assign a crew, set priority. | The job appears for the crew with its SLA. |
| U-901 | Technician | Open the job on the phone (see section 14), start it, add photos, finish with GPS. | The job moves to review with evidence attached. Finishing without required evidence is refused. |
| U-902 | Supervisor | Work orders → Reviews. Return one job and approve another. | A returned job goes back to the technician with a note. |
| U-903 | Supervisor | Work orders → Bulk. Preview and create jobs for several nodes. | The preview matches what is created. A DMA outside your scope is not offered. |
| U-904 | Any | Map. Switch light and dark and the basemap. | The map reloads cleanly; layers can be toggled. |
| U-905 | Any | Click an asset. | A popup follows the asset; the "On the map" link from Map → Assets opens the same asset. |
| U-906 | Any | Open `/map?asset=<id>` with an id from the asset list. | The map flies to it and opens its popup. An unknown id opens the whole map. |
| U-907 | Any | Run an upstream, downstream and isolation trace on the Kahawa West network. | The result highlights the pipes and valves; the affected customers match what you expect. |
| U-908 | Supervisor | Map → Reconcile. Open a work-order branch, review its edits, post it. | Conflicts are shown if any; posting is all or nothing. |
| U-909 | Supervisor | Delete an asset on a branch, then restore it. | A deleted-asset popup is shown; restore brings it back. |
| U-910 | Any | Map → DMAs and Tiers. | Counts match the network. |
| U-911 | Technician, then owner | Each: open the user menu (bottom of the sidebar) → Your profile. Try `abc` as a phone number, then save a real one. The owner then opens Settings → Team and permissions. | A bad number is refused with the reason. A good one is shown back as `+254...`. The team list and the person's panel show it; there the owner can add, change and remove numbers. |
| U-912 | Manager of access who is limited to an area | Settings → Team and permissions; open a person. (Grant "Grant and revoke permissions" to a member with limited coverage first.) | No numbers are shown; the panel says only someone who covers the whole organization can see or change them. |
| U-913 | Owner, supervisor, technician | Settings → Work order settings: set In-app notice on and SMS off, and save (the MAJISAFI seed switches SMS on when it has `COMMUNICATIONS_CREDENTIALS_KEY`; elsewhere it is off until someone switches it on). The supervisor raises a job for the technician, then one assigned to themselves. | The technician sees "<code> is assigned to you" under the bell; it opens the job. The supervisor gets no notice for a job given to themselves. |
| U-914 | Owner, supervisor | Switch SMS on and save. Raise one job for a person with a saved number and one for a person without (on MAJISAFI the seed gives Juma and Njeri made-up numbers; Achieng has none). `pnpm dev` (worker) must be running. | Messages shows one SMS to "<name> (staff)", paid from the wallet. Exceptions shows the other with the person's name as subject and a link to them in the team. |
| U-915 | Owner | Switch both choices off and save, then raise a job. On an organization without Communications, tick SMS. | The page says nobody is told, and nobody is. Without Communications the page warns before saving; a job raised with SMS on lists "Assignment SMS cannot be sent" with a link to the setting. |
| U-916 | Supervisor, owner | With SMS on and `pnpm dev` (worker) running, raise two jobs for a person with no saved number. Open Exceptions, then save a number for that person (Team and permissions, or their own profile), then raise a third job. | One open exception for that person, not two: "A message to a staff member was not sent: the member has no phone number", owned by an owner. Nothing about it appears under Communications → Fallback. Saving the number closes it. The two earlier SMS are not sent afterwards; the third job's SMS appears in Messages. |
| U-917 | Owner | With SMS on and the worker running, leave such an exception open (a job for another person with no number), then switch SMS off and save. | The open staff-SMS exception closes, with the note that assignment SMS is switched off. |

---

## 13. Water balance (NRW)

Requirements: R-01, R-02. These screens have not been checked in a browser yet, so record anything odd.

While the worker runs, a balance follows bills issued inside its window: it is recomputed within about an hour. Run U-950 to U-953 before billing a month that a balance covers (on BWP, the November cycle of U-400 to U-402 can move DMA-02 out of `low_coverage`).

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-950 | Manager | NRW. Open the list of DMAs. | The seeded DMAs show balances in the states `ok`, `low_coverage` and `incomplete`. |
| U-951 | Manager | Open DMA-KW1. | Inflow, billed use, assumed use, loss and coverage are shown; the numbers add up. |
| U-952 | Manager | Open a `low_coverage` DMA. | The page says why (too few accounts covered by bills or assumptions). |
| U-953 | Manager | Open an `incomplete` DMA. | The missing input is named; no zero is shown in its place. |
| U-954 | Manager | Find the open bulk-reading exception. | It has an owner and age. |
| U-955 | Owner | Settings → NRW. Change the assumed consumption for a category and re-run. | The balance changes in line with the assumption. |

---

## 14. Phone: the technician app (Mobile)

Requirements: U-02, NF-14, NF-41, K-07, N-07 (U-1008 to U-1010). Needs a built development app and a real Android phone.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-1000 | Technician | Sign in as `juma`. | You see Home, Map, +, Assets, Profile. Review is not shown. |
| U-1001 | Supervisor | Sign in as `njeri` (or any user with map posting). | A Review tab is shown. |
| U-1002 | Technician | Turn on airplane mode. Capture a reading with a photo and an asset with GPS. | Each is saved on the phone with a "waiting to sync" mark. |
| U-1003 | Technician | Turn the network back on. | Everything syncs once; each item shows its sync state; the office sees them. Nothing is duplicated. |
| U-1004 | Technician | Capture something, then close the app while it is syncing and reopen. | The sync resumes without a duplicate. |
| U-1005 | Technician | Scroll lists, pan the map, use for 30 minutes on a low-end phone. | Smooth enough to work; GPS does not drain the battery quickly. |
| U-1006 | Technician | Try the map with no basemap token configured. | A fallback is shown rather than a blank screen. |
| U-1007 | Supervisor | Open Review and post a branch. | The branch is merged on the main network. |
| U-1008 | Supervisor, then technician | With In-app notice on (U-913), the supervisor raises a job for the technician. On the technician's phone pull Home to refresh, then tap the bell. Tap the notice. Go back, leave Notifications and open it again. | The bell shows an unread count. The list, newest first, has "<code> is assigned to you" with the job's title, marked unread. Tapping it opens the job (syncing first if the phone does not have it yet). Seen notices are read: the count clears, and on reopening they are no longer marked. The web bell shows them read after the phone has reached the server. |
| U-1009 | Supervisor, then technician | Sync the phone, turn on airplane mode, open Notifications. Then, back online, have the supervisor cancel a job whose notice the phone shows, sync, and tap that notice. | Offline the saved notices are listed under "Offline. Showing what this phone saved". A job that is no longer on the phone is not opened: "Can't open this job" says why. |
| U-1010 | Technician | Profile → Your phone number. Enter `12345` and tap Save number, then a real number; then clear the field and save. Turn on airplane mode and open Profile again. | A bad number is refused with the reason. A good one is shown back as `+254...` and the web (Team and permissions) shows it too. An empty field removes it. Offline the number cannot be changed. |

---

## 15. Customer portal (Portal)

Requirements: U-01, NF-42, NF-43. Open `/portal/majisafi` in a private window, once on a desktop and once on a phone.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-1100 | Customer | Sign in with the seeded phone; read the code from the Communications message list. | You are signed in and see only your own accounts. |
| U-1101 | Customer | Enter a wrong code three times. | You are blocked for a while with a clear message. |
| U-1102 | Customer | Use a claim code (printed by the seed) instead of a phone. | Works once. A used code is refused. |
| U-1103 | Customer | Bills. Open a bill, then Print. | Every number on the bill can be explained in plain words. |
| U-1104 | Customer | Statements. | The running balance matches the staff view. |
| U-1105 | Customer | Pay. Start an M-Pesa payment (fake provider). | A pending request shows, then the payment appears under Payments and the balance drops. |
| U-1106 | Customer | Claim a payment with a transaction code and account number. Then claim a code that does not exist. | The claim is recorded for staff review. A code that does not exist gets the same answer, so the portal never reveals which codes exist. |
| U-1107 | Customer | Readings → New. Submit a reading. | It is saved and shown in your readings. |
| U-1108 | Customer | Dispute a bill's reading inside the window with a photo, then dispute one outside the window. | Both open a case. The first is high priority when it has a photo (normal without one); the second is accepted at normal priority, with a notice that the fast-check period has passed. |
| U-1109 | Customer | Complaints → New. Raise one with a photo. | You can follow its status. |
| U-1110 | Staff (owner) | Complaints. Open it, reply and resolve. | The customer sees the update. |
| U-1111 | Staff (owner) | Portal admin. Disable a customer's sign-in. | Their next request fails and they are signed out everywhere. |
| U-1112 | Customer | Try opening another customer's bill by changing the address. | Not found or refused; nothing of another customer is shown. |
| U-1113 | Customer | Keyboard-only: sign in and open a bill; test with a screen reader if you can. | Every control is reachable and labelled. |

---

## 16. Reports and exports (Reporting)

Requirements: X-01 to X-04, NF-13.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-1200 | Accountant | Reports. Open each report in the list. | Each loads with filters and a total that matches the screens. |
| U-1201 | Accountant | Export one to CSV and one to Excel. | The file opens and has the same rows as the screen. |
| U-1202 | Cashier | Run a report as Achieng. | Only Kahawa West data appears in the screen and in the export. |
| U-1203 | Manager | Exceptions → Queue. Filter by owner, age and kind. | The counts match the summary graphs. |

---

## 17. Moving data in (Migration)

Requirements: Q-01 to Q-10. Use the seeded `MG-` batch to look, and your own small test file to run.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-1300 | Migration lead | Migration → Templates. Download the templates. | One file per entity; the first column is the legacy id. |
| U-1301 | Migration lead | Upload a small tier B set with a few bad rows. | Errors list the row, the column and the reason; nothing is committed. |
| U-1302 | Migration lead | Fix the file and run a dry run. | A summary shows what would be created. |
| U-1303 | Migration lead | Commit. | Records appear with original dates; no bills were run and no messages sent. |
| U-1304 | Migration lead | Import the same file again. | Nothing new is created. |
| U-1305 | Migration lead | Migration → Reconciliation. Find the account with the open variance. | The difference is shown. Sign-off is refused. Accept it with a reason; sign-off then works only when every account is reconciled. |
| U-1306 | Migration lead | Migration → Baseline. | Active metered accounts without a trusted last reading are listed as NO_BASELINE; the first verified reading becomes the baseline and is not billed. |
| U-1307 | Migration lead | Migration → Parallel run. Upload a comparison file. | Counts, balances and last-cycle billing are compared within the tolerance setting; differences are listed. |
| U-1308 | Owner | Roll back the test batch. | Its records are removed and its legacy ids can be used again. |

---

## 18. Integrations (Public API and webhooks)

Requirements: K-11, NF-23.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-1400 | Owner | Integrations → API keys. Create a key. | The secret is shown once and never again. |
| U-1401 | Owner | Call the API with that key; then with a revoked key. | The first works; the second is refused. |
| U-1402 | Owner | Call the API rapidly past the limit. | Further calls are refused until the limit resets. |
| U-1403 | Owner | Integrations → Webhooks. Open an endpoint with deliveries. | Each delivery shows its status and attempts. |
| U-1404 | Owner | Make an endpoint fail. | Retries happen, then the delivery lands in the dead-letter list and an exception is raised. |

---

## 19. Separation between organizations (Security)

Requirements: NF-01, NF-02, NF-03.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-1500 | Owner of `kilima` | Sign in as `otieno@kilima.test`. Walk Accounts, Payments, Billing, Metering and Reports. | No Maji Safi name, account number or amount is visible anywhere. |
| U-1501 | Owner of `kilima` | Paste the address of a Maji Safi account or payment copied earlier. | Not found. |
| U-1502 | Owner of `kilima` | Export a report. | Only Kilima rows. |
| U-1503 | Owner | Switch off a module that has screens (for example Inventory) in the licensing screen. | The menu entry and the pages disappear; the other modules keep working. |

---

## 20. Things that must not fail quietly

Requirements: NF-22, NF-24.

| ID | Persona | Steps | Expect |
| --- | --- | --- | --- |
| U-1600 | Engineer | Stop the worker for five minutes, then start it. | Waiting jobs run once each; no duplicates. |
| U-1601 | Engineer | Feed a billing run a bad account (for example no tariff). | Only that account fails and an exception with owner and age appears; the rest are billed. |
| U-1602 | Engineer | Upload a broken file to an import and a statement. | A visible error, not a silent drop. |
| U-1603 | Accountant | Look at any ledger line posted before and try to change its amount. | There is no way to; only a reversal or note. |

---

## 21. Results sheet and sign-off

Copy this block for each session.

| Field | Value |
| --- | --- |
| Date | |
| Commit | |
| Tester and role | |
| Scenarios run / pass / fail / blocked | |
| Open S1 | |
| Open S2 | |

Failures log:

| ID | Severity | What you expected | What happened | Screenshot | Fixed in commit |
| --- | --- | --- | --- | --- | --- |

**Decision.** Tick one: ☐ Accepted ☐ Accepted with the listed S3/S4 items ☐ Fix and run again ☐ Stopped.

Owner signature and date: ______________________

### Known gaps going in (do not log these as new failures)

- Finance and GL, the Q-09 database connector, procurement and the Q-02 asset CSV import are not built.
- Real M-Pesa, bank and card sandboxes and real Africa's Talking delivery have never been exercised; only fakes.
- Photo upload needs the S3 settings in `.env`; without them, photo steps are blocked (B).
- Reading photos (Metering settings, on by default): a reading entered by office, technician or customer without a photo is accepted and also raises "Reading without photo", so reading steps leave more open exceptions than their Expect column names. Job dials (bulk meter jobs, disconnection, meter installation and change) take the job's first uploaded photo as the reading's evidence (the second for the new meter of a change), so they raise it only when the job has no photo. The job finish forms (web and phone) ask for a photo of the dial for those job kinds (not reconnection) while the rule is on; that is form validation only, the server accepts the job. Web Install, Replace and Remove on a meter take an optional photo per reading and warn when none is chosen; saved without one they raise it. A reading naming a photo that never arrives is queued 72 hours later (setting `graceHours`). Without the S3 settings a customer cannot send a portal reading while the rule is on: switch it off for the round, or mark those steps blocked (B).
- OQ-1 (rate above 300 units) is unanswered.
- NRW screens and the restyled screens have not been seen running.
- The technician app has not been run for a full offline day on a phone.
- Scheduled bulk meter reading jobs (U-314 to U-321): changing a schedule or its assignee does not reassign or cancel open jobs; an office reading leaves an open job open; one missed reading shows as two exceptions.
- Job assignment notices (U-911 to U-917, U-1008 to U-1010): a job given to a crew with no person named notifies nobody; the previous assignee is not told when a job is reassigned or unassigned; there are no push notifications.
