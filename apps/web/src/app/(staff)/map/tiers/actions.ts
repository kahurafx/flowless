"use server";

import { runAction } from "@/data/run-action";

/* Tiers and subnetworks are configuration (G-01, G-03): the procedures need `gis:configure` and audit every change. */

export async function createTier(input: { name: string; order: number }) {
  return runAction((api) => api.gis.tiers.create(input));
}

export async function updateTier(input: { id: string; patch: { name?: string; order?: number } }) {
  return runAction((api) => api.gis.tiers.update(input));
}

export async function deleteTier(id: string) {
  return runAction((api) => api.gis.tiers.delete({ id }));
}

export async function createSubnetwork(input: { name: string; tierId: string; controllerNodeId: string }) {
  return runAction((api) => api.gis.subnetworks.create(input));
}

export async function updateSubnetwork(input: { id: string; patch: { name?: string; tierId?: string; controllerNodeId?: string } }) {
  return runAction((api) => api.gis.subnetworks.update(input));
}

export async function deleteSubnetwork(id: string) {
  return runAction((api) => api.gis.subnetworks.delete({ id }));
}

/** Traces the membership on the live network and stamps the subnetwork as checked; says which others share nodes. */
export async function validateSubnetwork(id: string) {
  return runAction((api) => api.gis.subnetworks.validate({ id }));
}
