# Communications module (`packages/api/src/modules/communications`)

Phase 7 step C1 (N-01 to N-07 schema and skeleton; no delivery yet). Schema `communications` in `packages/db` (`0061_communications.sql`, grants and guards in `0062_communications_access.sql`). The module reads no other module's tables; other modules reach it through the kernel's `notify()` (publishes `notification.requested` only while Communications is licensed) and its events.

## What exists
- Tables (all RLS, `organization_id`, composite tenant keys, money bigint minor units): `message` (unique per organization on subject type, subject ref, channel and purpose = the dedupe key; states `queued/submitted/delivered/failed`; attempts, provider, provider reference, cost and currency), `provider_receipt` (append-only, unique per provider dedupe key), `template` (per key, language, channel), `campaign`, `wallet_ledger` (append-only, signed amounts; the balance is `sum(amount)` computed on read, never stored), `fallback_queue` (reason, route portal/email/print/technician; one open entry per subject and purpose) and `opt_out` (lifted, not deleted).
- Grants: `provider_receipt` and `wallet_ledger` are insert-only. `message` has no DELETE and the app role may UPDATE only the delivery columns (status, attempts, next_attempt_at, provider, provider_reference, cost, currency, last_error, submitted_at, delivered_at, updated_at); that is the one justified update path, since delivery is a state that moves. Trigger `communications.guard_message_status` allows only the moves in `MESSAGE_MOVES` (shared-types; a db test compares the SQL function to it). `fallback_queue` may update only its resolved columns, `opt_out` only `lifted_at`; neither is deleted.
- Vocabulary is in `packages/shared-types/src/communications.ts`; the schema's checks are built from it, so a new value needs a migration.
- Router `communicationsRouter` at `communications` (`procedures.ts`: `read` = `communications:read`, `send` reserved for C3): `messages.list`, `wallet.balance` (per currency), `fallback.list`. `events.ts` defines `communications.message_state_changed` and `communications.message_fallback_queued` (nothing publishes them yet).
- `registerKernel` is empty until C2.

## Deferred
- C2: the `notification.requested` consumer (render template, dedupe, opt-out and wallet checks, fallback), provider adapter and callbacks (receipts), retries job with exceptions on failure, wallet charge on delivery (delivery-confirmed charges off by default).
- C3: campaigns (run without duplicates), top-ups, template and opt-out management, web screens, seed data, "every account without a message is listed with a reason".
- No `MODULE_REQUIRES` entry: Communications degrades without Accounts (account-linked ids are opaque).
