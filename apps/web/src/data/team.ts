import {
  ADMIN_ROLES,
  isPermission,
  isPlaceholderEmail,
  parseRoles,
  type Area,
  type Permission,
  type RoleKey,
  type Route,
} from "@flowless/shared-types";
import { getAuth, getStaff } from "@/server/auth";
import { getHierarchy } from "./hierarchy";
import { getApi, requirePermission, type Session } from "./session";

export interface TeamMember {
  userId: string;
  name: string;
  /** Email for owners and admins; the username for staff (requirements §1). */
  signIn: string;
  /** False for staff who only have a username, so a promotion must ask for an email. */
  hasEmail: boolean;
  roles: RoleKey[];
  /** Extra permissions on top of the role's defaults (K-03). */
  grants: Permission[];
  /** Areas and routes the member is limited to; both empty means the whole organization. */
  scope: { areaIds: string[]; routeIds: string[] };
  /** Their number for staff notices (K-07), international digits; null when none or when the viewer may not see numbers. */
  phone: string | null;
}

export interface TeamData {
  members: TeamMember[];
  myUserId: string;
  /** The caller's own role, which decides whether they may deal with owners. */
  myRole: string;
  myPermissions: readonly Permission[];
  myScope: Session["access"]["scope"];
  /** Numbers are for members who cover the whole organization; others are told so. */
  seesPhones: boolean;
  areas: Area[];
  routes: Route[];
}

/** What the member types to sign in: owners and admins their email, others their username. */
function signInName(roles: readonly RoleKey[], email: string, username: string | undefined): string {
  const administers = roles.some((r) => ADMIN_ROLES.includes(r));
  if (administers && !isPlaceholderEmail(email)) return email;
  return username ?? email;
}

/** Members of the organization and their extra permissions. Needs `access:manage`. */
export async function listTeam(): Promise<TeamData> {
  const { access, organization, user } = await requirePermission("access:manage");
  const { headers, api } = await getApi();
  const seesPhones = access.scope.kind === "all";
  const [{ members }, usernames, grants, scopes, hierarchy, phones] = await Promise.all([
    getAuth().api.listMembers({ headers, query: { organizationId: organization.id, limit: 500 } }),
    getStaff().usernames(organization.id),
    api.access.grants(),
    api.access.scopes(),
    getHierarchy(),
    // Refused to a member limited to some areas or routes, so it is not asked for them.
    seesPhones ? api.access.phones() : [],
  ]);
  const phoneOf = new Map(phones.map((p) => [p.userId, p.phone]));
  return {
    myUserId: user.id,
    myRole: access.role,
    myPermissions: access.permissions,
    myScope: access.scope,
    seesPhones,
    areas: hierarchy.areas.filter((a) => !a.archivedAt),
    routes: hierarchy.routes.filter((r) => !r.archivedAt),
    members: members
      .map((m) => ({
        userId: m.userId,
        name: m.user.name,
        signIn: signInName(parseRoles(m.role), m.user.email, usernames[m.userId]),
        hasEmail: !isPlaceholderEmail(m.user.email),
        roles: parseRoles(m.role),
        grants: grants.filter((g) => g.userId === m.userId).map((g) => g.permission).filter(isPermission),
        scope: scopes.find((sc) => sc.userId === m.userId) ?? { areaIds: [], routeIds: [] },
        phone: phoneOf.get(m.userId) ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}
