# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Flowless is a pnpm + Turborepo monorepo: a multi-tenant water-utility platform with a Next.js web app, an Expo field app, a worker, and shared internal packages under the `@flowless/*` scope. Phases 0 to 10 plus NRW (the first half of Phase 11) are built (kernel, Work Orders, GIS, Accounts, Tariffs, Billing, Metering, Payments, the public API and webhooks, Communications, Import and migration, the technician app and customer portal, Collections and Inventory, and non-revenue water; Finance and GL, the second half of Phase 11, is not started); the current status, how to resume and what comes next are at the top of `docs/build-plan.md` ("Status and how to resume"). Read that first in a new session.

## Commands

Run from the repo root (pnpm 10 is the package manager; Turbo orchestrates tasks):

```bash
pnpm install
pnpm dev            # turbo run dev — all apps with a dev script (web)
pnpm build          # turbo run build
pnpm lint           # turbo run lint
pnpm check-types    # turbo run check-types
```

Target one workspace with Turbo's filter, e.g. `pnpm turbo run check-types --filter=web` or `--filter=@flowless/db`, or run a package script directly: `pnpm --filter web dev`.

`pnpm dev` also starts `apps/worker` (the outbox dispatcher). Replay an organization's events to one consumer with `pnpm --filter worker replay -- --consumer <name> --organization <id> [--since <date>]`.

Mobile (`apps/mobile`) is not started by `pnpm dev`; it needs a development build (MapLibre is native): `pnpm --filter mobile android` / `ios` once, then `pnpm --filter mobile start`. `pnpm lint` runs its `expo lint` (with the module-boundaries rule), `pnpm check-types` its `tsc`, and `pnpm test` its Vitest unit tests. It reads `EXPO_PUBLIC_API_URL` (default: port 3000 on the machine serving the bundle). See `apps/mobile/CLAUDE.md`.

Local services and database:

```bash
pnpm bootstrap      # copy .env.example → .env (if missing), docker compose up (Postgres 17 with PostGIS :54320, Redis :63790), migrate, seed
pnpm db:generate    # drizzle-kit generate after changing packages/db/src/schema
pnpm db:migrate     # bootstrap roles + apply migrations (uses DATABASE_ADMIN_URL)
pnpm db:seed        # packages/seed: dev organizations, users, settings, areas, routes, scopes, the Kahawa West network and jobs (Phase 2) and tariffs, accounts, applications and exceptions (Phase 3) and fake M-Pesa credentials, payments in several states, a suspense item, manual receipts, a claim, a reconciliation run, an API key and a webhook endpoint (Phase 6) and Communications data (the fake SMS provider, default templates, a wallet top-up, messages delivered, failed and held, a fallback entry, an opt-out, three meters on Route 7 and a bill-message campaign; needs `COMMUNICATIONS_CREDENTIALS_KEY`, otherwise that part is skipped) (Phase 7) and staff phone numbers for juma and njeri, with job assignment SMS switched on and one delivered staff message when that key is set (K-07; the product default is SMS off) and a Migration demo (a tier B legacy batch under the `MG-` prefix with one variance accepted and one open, and a parallel-run comparison file) (Phase 8) and Portal demo data (two claim codes, a complaint in progress and one resolved, an open and a resolved reading disagreement on two demonstration meters; the seed prints the demo customers' phones, the sign-in code is in the message list) (Phase 9) and Inventory (stores, billable and consumable items, a consumable drawn by two crews, serialized meters, a low-stock item, pipe charged to a job) and Collections demo data (rules on, overdue accounts across the ageing buckets, a commitment in good standing and a defaulted one, accounts kept off the disconnection list for each reason, a disconnection job raised, a dispute with a rebate awaiting approval, a write-off request; needs `DATABASE_ADMIN_URL` to date the bills) (Phase 10) and NRW demo data (bulk meters on DMA-KW1 and DMA-G1 with readings, bills, a revenue case with assessed units, balances in the `ok`, `low_coverage` and `incomplete` states, an open bulk-reading exception, loss assumptions and the owner schedule; the last seed, after Collections) (Phase 11), with a daily bulk meter reading task on DMA-KW1 assigned to juma and its first jobs raised (M-12); idempotent. Code MAJISAFI, wanjiru@majisafi.test (owner) or usernames baraka (clerk) / achieng (cashier, limited to Kahawa West), password flowless-dev-password
pnpm db:seed:bwp    # packages/seed: the UAT organization `bwp` (separate from db:seed): all roles, 1,200 imported customers, Aug-Oct 2026 history, UAT scenario records, network and NRW. Needs packages/seed/data/bwp/balances.csv (real personal data, gitignored; or BWP_DATA_FILE), DATABASE_ADMIN_URL, PAYMENT_CREDENTIALS_KEY, COMMUNICATIONS_CREDENTIALS_KEY and a date on or after 2026-11-18; about 8.5 minutes from empty, with `pnpm dev` stopped. See packages/seed/CLAUDE.md
pnpm test           # turbo run test — Vitest; integration tests start their own Postgres via Testcontainers (Docker required)
```

Env lives in the root `.env`. `apps/web` loads it with `process.loadEnvFile` in `next.config.ts` (already-set variables win; a missing file is fine). The web DB pool is created on first request (`src/server/db.ts`), so `next build` needs no database env.

## Architecture

- `apps/web` (package name `web`): Next.js 16 App Router, React 19, Tailwind v4 (via `@tailwindcss/turbopack` loader in `next.config.ts`), shadcn/ui with the `base-nova` style on `@base-ui/react` (not Radix). `cacheComponents` and `partialPrefetching` are enabled. Path alias `@/*` → `src/*`. `check-types` runs `next typegen` before `tsc`.
- `apps/mobile` (package name `mobile`): the offline-first technician app, Expo SDK 58 / React Native 0.88 with Expo Router (routes in `src/app/`), ported from Majimap's field app. A tRPC client (`import type { AppRouter }` only) and a Better Auth Expo client; local-first state in sqlite with an ops queue that syncs idempotent, client-minted-id calls; job, map, capture and review screens; photos through the file service. Structure, sync and env vars are in `apps/mobile/CLAUDE.md`.
- `packages/*` — internal packages, all ESM, **no build step**: each exports raw TypeScript via `"exports": { ".": "./src/index.ts" }` and is consumed directly by the apps' bundlers. Scripts: `lint`, `check-types`, and `test` where a package has tests.
  - `shared-types` — types and constants shared across web and mobile (sign-in identifiers, permissions, enums).
  - `api` — tRPC: the only place procedures live (`kernel/` plus one folder per module under `modules/`: `accounts`, `tariffs`, `billing`, `metering`, `payments`, `work-orders`, `gis`, `communications`, `migration`, `portal`, `collections`, `inventory`, `nrw` so far, plus the kernel `integrations` router for the public API and webhooks). Each module has its own `CLAUDE.md`; start with `packages/api/CLAUDE.md`.
  - `db` — Drizzle schema per module, migrations, runtime roles, RLS policies, `withTenant`.
  - `auth` — Better Auth (organization + twoFactor plugins); owns the `auth` Postgres schema, generated into `packages/db/src/schema/auth.ts` by `pnpm --filter @flowless/auth auth:generate`.
  - `seed` — `pnpm db:seed`: dev data, identities from `@flowless/auth/dev-seed`, everything else through the API as the owner.
  - `network` — pure graph traces (directional, isolation, subnetwork and DMA membership, geo helpers) shared by API, web and mobile; ported from Majimap, no I/O. `billing-engine` — pure billing library, no I/O. `apps/worker` — outbox dispatcher and job runner.
- Target layout and module boundary rules: `docs/build-plan.md` → "Code layout". Follow it when adding code; update it in the same change if the layout has to move.
  - `typescript-config` — `base.json` (strict, `noUncheckedIndexedAccess`, Bundler resolution, `noEmit`); packages extend it. The apps use their own framework tsconfigs instead.
  - `eslint-config` — flat config exported as `@flowless/eslint-config/base`; packages re-export it from `eslint.config.js`. Web uses `eslint-config-next` instead.
- New internal packages should follow the same shape (`@flowless/<name>`, `workspace:*` deps, extend the shared tsconfig/eslint config).

## Framework-specific rules (read the per-app AGENTS.md)

Both apps pin versions newer than typical training data, and each has an `AGENTS.md` that must be followed when working there:

- **Web** (`apps/web/AGENTS.md`): Next.js 16 has breaking changes — read the relevant guide in `apps/web/node_modules/next/dist/docs/` before writing Next.js code and heed deprecation notices. The AGENTS.md block is regenerated by `next dev`; commit it rather than removing it.
- **Mobile** (`apps/mobile/AGENTS.md`): don't trust memory for Expo APIs — check the versioned docs at `https://docs.expo.dev/versions/v58.0.0/` or `https://docs.expo.dev/llms.txt`. Add dependencies with `npx expo install <pkg>` (not `pnpm add`) so versions match the SDK. Never hand-edit generated `ios/`/`android/` dirs; configure native behavior via `app.json` and config plugins. Run lint (`npx expo lint`) and typecheck before calling a mobile task done.

# Flowless: rules for every change
- Read docs/requirements.md first (what to build; requirement IDs), then docs/build-plan.md (which phase owns the ID and where the code goes). Cite requirement IDs. Propose a task list before writing code.
- docs/billing-engine.html is the executable reference for requirements §6; where they disagree, requirements.md wins.
- Money is integer minor units (bigint in DB). Never floats. Round once per line.
- Every table has organization_id and a Postgres RLS policy. No query bypasses it. The only exception is Better Auth's `auth` schema, isolated by role instead (only `packages/auth` touches it; see docs/build-plan.md → Identity and tenancy).
- Modules never read each other's tables. They talk through events (transactional outbox) or a published interface. A module that is not licensed must not break any other.
- Ledger, readings and invoices are append-only. Corrections are reversals, credit notes, debit notes or re-bills. Never UPDATE posted money.
- Derived values (previous reading, balance, statement running total) are computed, never stored in editable fields.
- Behavior is configuration per organization, never per-tenant code.
- Every background job failure becomes a visible exception with owner and age. No silent failures.
- Add or update tests with every change. packages/billing-engine must keep its invariant and property tests green.
- Consult the advisor before locking a plan, after the same error occurs twice, and before calling a task done.
- Small commits, conventional messages, no unrelated refactors.
- A phase is done only when its acceptance checks pass. Tests are off in CI for now, so run `pnpm test` locally before calling a step done. Do not start the next phase on red tests.
- Process (the owner's standing rules): never `git push`; work on local branches, fast-forward into local `main`. Propose a task list, then one agent per step in a git worktree; the lead verifies and merges each step and re-runs lint, types and all tests on `main`. Agents commit small and use a scratch database, never the shared dev database. See `docs/build-plan.md` → "Status and how to resume".
