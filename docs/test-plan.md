# Flowless system test plan and results register

Purpose: run the built system against `docs/requirements.md` by hand and by script, and record what works and what does not. Automated tests (`pnpm test`) already prove the logic; this plan covers what they cannot: the screens, the devices, the browser, load, and the system running as one.

## 1. How to run a pass

1. Environment: `pnpm bootstrap` on a clean checkout (never the shared dev database for destructive tests; use a scratch database). Web at `pnpm dev`, worker running, mobile on a rebuilt dev client (`pnpm --filter mobile android`).
2. Pre-flight: `pnpm lint && pnpm check-types && pnpm test` green on `main`. Record the commit.
3. Sign in as each seeded persona (MAJISAFI, password `flowless-dev-password`): wanjiru (owner), baraka (clerk), achieng (cashier, Kahawa West only), a technician, a portal customer (phone from the seed output).
4. Run the scenarios in section 3 in order. For each one write a row in the register (section 5): ID, result, evidence (screenshot or note), defect link.
5. Result values: **Pass**, **Fail** (does not meet the requirement), **Partial** (works with a defect), **Blocked** (could not run), **N/A**.
6. Severity of a Fail: **S1** wrong money, data leak or data loss; **S2** feature unusable or silent failure; **S3** wrong but workable; **S4** cosmetic.
7. A pass is done when every S1 and S2 is fixed or accepted by the owner in writing in the register.

## 2. Tracks

| Track | What | Who or how | Requirements |
| --- | --- | --- | --- |
| A. Automated gate | lint, types, `pnpm test`, billing-engine property tests, tenant isolation test | CI-style, local | NF-02, NF-31, NF-60 |
| B. Functional walkthrough | each module end to end in the browser, per persona | manual, section 3 | 4.1 to 4.15 |
| C. Security and isolation | two-tenant canary, scope limits, MFA, audit | manual plus script | NF-01 to NF-07, K-03 |
| D. Usability and accessibility | restyle review, keyboard, contrast, screen reader, phone width | manual | NF-40 to NF-43 |
| E. Mobile and offline | technician app on a low-end Android, airplane mode, resume | device | NF-14, NF-41 |
| F. Performance and load | billing run, import, callback burst, screen p95 | script on scratch DB | NF-10 to NF-13, NF-62 |
| G. Reliability | job failure becomes an exception, restore drill, replay | manual plus script | NF-20 to NF-24, NF-61 |
| H. Migration and parallel run | tier B import, reconcile, compare with legacy | manual | 4.15, Q-10 |

## 3. Functional scenarios (track B)

Each scenario names the requirement it checks. "Expect" is the pass condition.

**Kernel and shell (4.1, X-02, NF-24, NF-40)**
- B-01 Sign in as owner, clerk, cashier, technician. Expect: each sees only the menu items their permissions allow; the owner sees the grouped drill-down sidebar, a small role sees a flat list.
- B-02 Sidebar: open every group, use the back control, the command palette, deep link to a page inside a group. Expect: the right group opens, the active item is marked, nothing is unreachable.
- B-03 Overview shows "My open items" with the oldest assigned exceptions first.
- B-04 Exceptions summary shows graphs for the role and only the areas in scope (K-03); clicking a chart opens the queue filtered to it; resolving an item updates counts.
- B-05 Force a job failure (stop a dependency or feed a bad file). Expect: an exception with owner and age appears, no silent failure (NF-24).

**Network map and GIS (4.11, G-01 to G-03, NF-42)**
- B-10 `/map` is full screen; switch light and dark theme and basemap; popups float and follow the asset; trace card floats; the layers panel toggles layers.
- B-11 `/map?asset=<id>` flies to the asset and opens its popup; an unknown id opens the whole map.
- B-12 Trace (upstream, downstream, isolation) on the Kahawa West network; results match the data.
- B-13 Branches: edit on a work-order branch, see the deleted-asset popup, restore, merge to main.
- B-14 Register screens: assets, asset detail, DMAs, DMA detail, tiers. Expect: filters, scope limits, "On the map" links.
- B-15 Bulk jobs (`/work-orders/bulk`): preview, create for nodes, structures and pipes; the DMA picker lists only DMAs in scope; an id from another organization is refused (CONFLICT, not a 500).

**Accounts and Tariffs (4.2, 4.3)**: B-20 new connection application through to activation; B-21 change of name, succession, relocation; B-22 tariff versions (past, current, scheduled) and category assignment; B-23 data-quality exceptions raised and cleared.

**Metering and Billing (4.4, 4.5, section 6)**: B-30 enter readings, flag zero and duplicate; B-31 run a cycle, issue usage invoices, confirm a cycle cannot close with unexplained accounts; B-32 credit note, debit note, void, re-bill, final bill; B-33 account statement running total equals the derived balance; B-34 reproduce the section 6 scenarios S-1 to S-10 by hand for three accounts and compare to `billing-engine.html`. Open question OQ-1 (rate above 300 units) blocks exact legacy bills above 300 units.

**Payments (4.6)**: B-40 fake M-Pesa callback, duplicate callback (idempotent), unmatched payment to suspense, manual receipt, claim, reconciliation run; B-41 public API key call and a webhook delivery with retry and dead letter.

**Communications (4.7)**: B-50 template send, delivered and failed states, hold and fallback, opt-out honoured, wallet top-up, campaign for bills.

**Collections and Inventory (4.8, 4.9)**: B-60 ageing buckets, rules, commitment in good standing never on the disconnection list; B-61 disconnection job to completion to reconnection; B-62 dispute with rebate approval, write-off request; B-63 stock movements, low-stock exception, serial meters, material charged to a job.

**NRW (4.12)**: B-70 DMA water balance states `ok`, `low_coverage`, `incomplete`; bulk reading exception; loss assumptions. (Not yet browser-checked.)

**Portal and Mobile (4.13)**: B-80 portal sign-in code, claim code, complaint, reading disagreement; B-81 see track E.

**Reporting and Settings (4.14)**: B-90 each report and export runs on read models and respects scope; B-91 settings sub-headings (Organization, Module settings, Access and audit) all load and save; audit trail records the change (NF-07).

## 4. Other tracks, checklists

**C Security.** C-01 With two seeded tenants, sign in as tenant A and walk every list page and export: no tenant B identifier anywhere (NF-02). C-02 Cashier limited to Kahawa West cannot see other areas by URL, API or export. C-03 Permission denied states are explained, not blank. C-04 MFA enrolment and sign-in; lockout after repeated failures. C-05 Credentials never appear in responses or logs.

**D Usability.** D-01 Keyboard-only pass of sign in, sidebar, a data grid and a form. D-02 Contrast: `tokens-contrast.test.ts` passes, and eyeball both themes. D-03 Phone width (360 px) for web and portal: no horizontal scroll. D-04 Plain-language customer text and every bill number explainable (NF-43). D-05 Poppins loads, figures use the mono face and align.

**E Mobile.** E-01 Fresh dev client builds with the new `expo-font` and Poppins. E-02 Floating tab bar: Home, Map, +, Assets, Review (only with `gis:post`), Profile. E-03 Map renders with the configured basemap; note behaviour with no token (fallback). E-04 Airplane mode: capture a job and photos, reconnect, ops queue syncs once, no duplicates (idempotent ids). E-05 Kill the app mid-sync and resume. E-06 Low-end Android: scroll, map pan, battery-aware GPS.

**F Performance.** F-01 Billing run of 100,000 accounts per hour per tenant on a scratch database (NF-11). F-02 Import of a large legacy file. F-03 Callback burst at month end. F-04 p95 under 2 s on the main grids with 200,000 accounts.

**G Reliability.** G-01 Kill the worker mid-run, restart: jobs resume, nothing doubled. G-02 Outbox replay to one consumer (`pnpm --filter worker replay`). G-03 Backup restore drill (NF-21). G-04 Replay migrated invoices through the engine and compare (NF-61).

**H Migration.** H-01 Tier B import of the sample set; second import creates nothing. H-02 Reconciliation: one account short until the difference is accepted with a reason; sign-off refused until all are reconciled. H-03 Parallel-run report: counts, balances, last-cycle billing, differences; tolerance from the setting.

## 5. Results register

Copy this table into a new section per pass, headed by date, commit and tester.

| ID | Requirement | Result | Severity | Evidence | Defect or note |
| --- | --- | --- | --- | --- | --- |
| B-01 | K-03, NF-03 | | | | |
| B-02 | X-02 | | | | |
| (one row per scenario above) | | | | | |

Summary block per pass: counts of Pass, Fail, Partial, Blocked; list of S1 and S2 items; decision (accept, fix and re-run, or stop).

## 6. Known gaps going into the first pass

- Nothing in the UI restyle has been seen running yet (web and mobile).
- NRW screens were built but never browser-checked.
- Finance and GL (second half of Phase 11) is not built; Q-02 asset CSV import under Migration is not built; `capture_customers` bulk jobs need an Accounts port.
- Mobile basemap token and fallback, mono figures on remaining mobile money and counts, and per-organization inspection intervals are open.
- Carto basemap terms must be confirmed before production.
- `expo-doctor` has not been run; the dev client needs a rebuild.
- OQ-1 (rates above 300 units) is unanswered.
