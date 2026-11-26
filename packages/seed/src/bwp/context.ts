import type { createCaller, Session } from "@flowless/api";
import type { Database } from "@flowless/db";

export type Api = ReturnType<typeof createCaller>;

/** What every step of `seed-bwp.ts` is given. Write through the API (`api`, `as`), never with SQL. */
export interface BwpContext {
  organizationId: string;
  db: Database;
  /** The database owner (DATABASE_ADMIN_URL), only for dev backdating as in seed-accounts.ts; null when not set. */
  admin: Database | null;
  /** The API as the organization's owner. */
  api: Api;
  /** The owner's session, for callers that need their own context (file uploads to an in-memory store). */
  session: Session;
  /** The API as a staff member, signed in the way their role signs in. For work the owner must not do alone (approvals). */
  as: (username: string) => Promise<Api>;
  /** User id by username; the owner is under the local part of their email. */
  userIds: ReadonlyMap<string, string>;
  /** Delivers pending events, as the worker would. */
  drain: () => Promise<unknown>;
}

export function userId(ctx: BwpContext, username: string): string {
  const id = ctx.userIds.get(username);
  if (!id) throw new Error(`No member ${username} in the organization`);
  return id;
}
