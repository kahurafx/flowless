import { recordAudit, type AuditSource } from "@flowless/db";
import * as authSchema from "@flowless/db/auth-schema";
import {
  ADMIN_ROLES,
  isPlaceholderEmail,
  LOCAL_USERNAME_PATTERN,
  mayManageRole,
  parseRoles,
  qualifiedUsername,
  staffPlaceholderEmail,
  type Permission,
  type RoleKey,
} from "@flowless/shared-types";
import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Auth } from "./auth";

type Db = PostgresJsDatabase<typeof authSchema>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
const { account, member, organization, user } = authSchema;

/** The administrator making the change, as the API resolved them for this request. */
export interface StaffActor {
  organizationId: string;
  userId: string;
  /** Effective permissions: role defaults plus extra grants (K-03). */
  permissions: ReadonlySet<Permission>;
  source: AuditSource;
}

export interface NewStaff {
  name: string;
  /** Local to the organization; stored as "<code>.<username>". */
  username: string;
  /** Temporary: the administrator hands it to the person. */
  password: string;
  role: RoleKey;
  /** Required for owners and admins, who sign in by email; ignored for other roles. */
  email?: string;
}

export interface RoleChange {
  userId: string;
  role: RoleKey;
  /** Needed when someone without an email of their own becomes an owner or admin. */
  email?: string;
}

export type StaffRefusal = "BAD_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT";
export type StaffResult<T> = { ok: true; value: T } | { ok: false; code: StaffRefusal; message: string };

/** Thrown so the transaction rolls back; callers get it as a result. */
class Refused extends Error {
  constructor(
    readonly code: StaffRefusal,
    message: string,
  ) {
    super(message);
  }
}

/** Unique constraints of `auth.user` an administrator can run into. */
const TAKEN: Record<string, string> = {
  user_username_unique: "That username is already taken",
  user_email_unique: "That email is already in use",
};

async function attempt<T>(change: () => Promise<T>): Promise<StaffResult<T>> {
  try {
    return { ok: true, value: await change() };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, code: error.code, message: error.message };
    const cause = (error as { cause?: { code?: string; constraint_name?: string } }).cause;
    const taken = cause?.code === "23505" ? TAKEN[cause.constraint_name ?? ""] : undefined;
    if (taken) return { ok: false, code: "CONFLICT", message: taken };
    throw error;
  }
}

/**
 * The organization's member rows, locked until the transaction ends so that concurrent
 * changes run one after another (two owners cannot demote each other), with the actor's
 * own row and name among them.
 */
async function lockMembers(tx: Tx, actor: StaffActor) {
  const members = await tx
    .select({ id: member.id, userId: member.userId, role: member.role })
    .from(member)
    .where(eq(member.organizationId, actor.organizationId))
    .orderBy(member.id)
    .for("update");
  const me = members.find((m) => m.userId === actor.userId);
  if (!me || !actor.permissions.has("access:manage")) {
    throw new Refused("FORBIDDEN", "You may not manage this organization's staff");
  }
  return { members, me, myName: (await userRow(tx, actor.userId)).name };
}

async function userRow(tx: Tx, userId: string) {
  const [row] = await tx
    .select({ name: user.name, email: user.email, username: user.username })
    .from(user)
    .where(eq(user.id, userId));
  return row!;
}

function requireMayManage(actorRole: string, actor: StaffActor, role: RoleKey) {
  if (mayManageRole(actorRole, actor.permissions, role)) return;
  throw new Refused(
    "FORBIDDEN",
    role === "owner" ? "Only an owner may create or change an owner" : `The ${role} role holds permissions you do not`,
  );
}

/** An email the person can sign in with, as owners and admins do. */
function signInEmail(email: string | undefined): string {
  const value = email?.trim().toLowerCase();
  if (!value) throw new Refused("BAD_REQUEST", "Owners and administrators sign in by email, so an email is required");
  if (isPlaceholderEmail(value)) throw new Refused("BAD_REQUEST", "That email address cannot be used");
  return value;
}

/**
 * Staff accounts and roles (K-03), the administrator's identity writes. Each change and its
 * audit entry (K-06) commit in one transaction. Better Auth's endpoints are not used:
 * `signUpEmail` then `addMember` are two transactions (a failure between them leaves a user
 * holding the username) and audit as the system, and `update-member-role` knows role
 * permissions only, not Flowless grants, and lets people change their own role.
 */
export function createStaffDirectory(db: Db, auth: Auth) {
  return {
    /** Creates a user with a temporary password and makes them a member. No email is sent. */
    add: (actor: StaffActor, input: NewStaff) =>
      attempt(async () => {
        const name = input.name.trim();
        if (!name) throw new Refused("BAD_REQUEST", "A name is required");
        const local = input.username.trim().toLowerCase();
        if (!LOCAL_USERNAME_PATTERN.test(local)) {
          throw new Refused(
            "BAD_REQUEST",
            "A username is 2 to 32 letters, digits, dots, dashes or underscores, starting with a letter or digit",
          );
        }
        const { password } = await auth.$context;
        const { minPasswordLength, maxPasswordLength } = password.config;
        if (input.password.length < minPasswordLength || input.password.length > maxPasswordLength) {
          throw new Refused("BAD_REQUEST", `The password must be ${minPasswordLength} to ${maxPasswordLength} characters`);
        }
        // Better Auth's own hasher, so its sign-in verifies it.
        const hash = await password.hash(input.password);

        return db.transaction(async (tx) => {
          const { me, myName } = await lockMembers(tx, actor);
          requireMayManage(me.role, actor, input.role);
          const [org] = await tx
            .select({ code: organization.slug })
            .from(organization)
            .where(eq(organization.id, actor.organizationId));
          const username = qualifiedUsername(org!.code, local);
          const administers = ADMIN_ROLES.includes(input.role);
          const email = administers ? signInEmail(input.email) : staffPlaceholderEmail(org!.code, local);

          const [created] = await tx
            .insert(user)
            .values({ name, email, username, displayUsername: username })
            .returning({ id: user.id });
          const userId = created!.id;
          await tx.insert(account).values({ userId, accountId: userId, providerId: "credential", password: hash });
          await tx
            .insert(member)
            .values({ organizationId: actor.organizationId, userId, role: input.role, createdAt: new Date() });
          await recordAudit(tx, {
            organizationId: actor.organizationId,
            source: actor.source,
            actorUserId: actor.userId,
            actorLabel: myName,
            action: "member.add",
            subjectType: "member",
            subjectId: userId,
            after: { name, username: local, role: input.role, ...(administers && { email }) },
          });
          return { userId };
        });
      }),

    /**
     * Replaces a member's role; extra grants and scope restrictions stay. Nobody changes
     * their own role and only an owner touches an owner, so an owner always remains: the
     * one making the change.
     */
    setRole: (actor: StaffActor, input: RoleChange) =>
      attempt(() =>
        db.transaction(async (tx) => {
          const { members, me, myName } = await lockMembers(tx, actor);
          if (input.userId === actor.userId) throw new Refused("FORBIDDEN", "You cannot change your own role");
          const target = members.find((m) => m.userId === input.userId);
          if (!target) throw new Refused("NOT_FOUND", "Member not found");
          for (const role of [...parseRoles(target.role), input.role]) requireMayManage(me.role, actor, role);
          if (target.role === input.role) return;

          // Whoever holds the new role must still be able to sign in.
          const person = await userRow(tx, input.userId);
          let email: string | undefined;
          if (ADMIN_ROLES.includes(input.role)) {
            if (isPlaceholderEmail(person.email)) email = signInEmail(input.email);
          } else if (!person.username) {
            throw new Refused("BAD_REQUEST", "This member has no username, so they could not sign in with that role");
          }
          if (email) await tx.update(user).set({ email }).where(eq(user.id, input.userId));
          await tx.update(member).set({ role: input.role }).where(eq(member.id, target.id));
          await recordAudit(tx, {
            organizationId: actor.organizationId,
            source: actor.source,
            actorUserId: actor.userId,
            actorLabel: myName,
            action: "member.change_role",
            subjectType: "member",
            subjectId: input.userId,
            before: { role: target.role },
            after: { role: input.role, ...(email && { email }) },
          });
        }),
      ),

    /** Members' local usernames by user id, for those who have one. */
    usernames: async (organizationId: string): Promise<Record<string, string>> => {
      const rows = await db
        .select({ userId: member.userId, username: user.username })
        .from(member)
        .innerJoin(user, eq(user.id, member.userId))
        .where(eq(member.organizationId, organizationId));
      return Object.fromEntries(
        rows.flatMap((r) => (r.username ? [[r.userId, r.username.slice(r.username.indexOf(".") + 1)]] : [])),
      );
    },
  };
}

export type StaffDirectory = ReturnType<typeof createStaffDirectory>;
