// Seeded readings are history and demonstrations typed with no meter photo, so while a seed runs, Metering's photo rule
// (`metering.photos`, M-04) is switched off through the ordinary settings API: otherwise every seeded reading would put an
// item in the exception queue. Each run that finds the rule on adds two setting versions (off, then on again).
import type { Api } from "./bwp/context";

const KEY = "metering.photos";

/**
 * Switches the rule off and returns what switches it back on (safe to call twice; call it in a `finally` too). A rule that is
 * already off, or an organization without Metering, is left as it is.
 */
export async function pausePhotoRule(api: Api): Promise<() => Promise<void>> {
  const current = async () => (await api.config.list()).find((s) => s.key === KEY);
  const set = async (required: boolean) => {
    await api.config.set({ key: KEY, value: { required }, expectedVersion: (await current())!.latestVersion, reason: required ? "Seed finished: readings need a photo again" : "Seeding readings without photos" });
  };
  const found = await current();
  if (!(found?.value as { required?: boolean } | undefined)?.required) return async () => {};
  await set(false);
  let paused = true;
  return async () => {
    if (!paused) return;
    await set(true);
    paused = false;
  };
}
