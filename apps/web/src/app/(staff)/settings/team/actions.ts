"use server";

import { clientErrorMessage } from "@flowless/api";
import type { Permission, RoleKey } from "@flowless/shared-types";
import { refresh } from "next/cache";
import { runAction } from "@/data/run-action";
import { getApi } from "@/data/session";

/** Creates a staff account with a temporary password (K-03). The procedure enforces who may. */
export async function addStaffAction(input: { name: string; username: string; password: string; role: RoleKey; email?: string }) {
  return runAction((api) => api.access.addMember(input));
}

/** Changes a member's role (K-03). `email` only for a first promotion to owner or admin. */
export async function setRoleAction(userId: string, role: RoleKey, email?: string) {
  return runAction((api) => api.access.setRole({ userId, role, email }));
}

/** Saves or removes (null) a member's number for staff notices (K-07). The procedure checks who may and the number. */
export async function setPhoneAction(userId: string, phone: string | null) {
  return runAction((api) => api.access.setPhone({ userId, phone }));
}

/**
 * Grants or revokes one extra permission (K-03). The procedure enforces `access:manage`
 * and that the caller holds what they grant; this only reports its message.
 */
export async function setPermission(userId: string, permission: Permission, granted: boolean) {
  const { api } = await getApi();
  try {
    await (granted ? api.access.grant({ userId, permission }) : api.access.revoke({ userId, permission }));
  } catch (error) {
    const message = clientErrorMessage(error);
    if (message) return { error: message };
    throw error;
  }
  refresh();
  return { error: null };
}

/** Replaces a member's scope restrictions (K-03). Empty lists mean the whole organization. */
export async function setScope(userId: string, areaIds: string[], routeIds: string[]) {
  const { api } = await getApi();
  try {
    await api.access.setScope({ userId, areaIds, routeIds });
  } catch (error) {
    const message = clientErrorMessage(error);
    if (message) return { error: message };
    throw error;
  }
  refresh();
  return { error: null };
}
