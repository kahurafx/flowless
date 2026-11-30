import { parseRoles } from "@flowless/shared-types";
import { roleLabel } from "@/lib/permission-labels";
import { getApi, getSession } from "./session";

/** The signed-in member's own details. Every staff member may read and change their number (K-07). */
export async function getProfile() {
  const [{ user, access, organization }, { api }] = await Promise.all([getSession(), getApi()]);
  const { phone } = await api.access.myPhone();
  return {
    name: user.name,
    roles: parseRoles(access.role).map((r) => roleLabel[r]).join(", "),
    organization: organization.name,
    phone,
  };
}
