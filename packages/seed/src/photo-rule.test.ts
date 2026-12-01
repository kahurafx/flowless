import { describe, expect, it } from "vitest";
import type { Api } from "./bwp/context";
import { pausePhotoRule } from "./photo-rule";

/** The two settings calls the helper makes, over one in-memory setting. */
function fakeApi(required: boolean | null) {
  const writes: { required: boolean; expectedVersion: number }[] = [];
  let value = required;
  const config = {
    list: async () => (value === null ? [] : [{ key: "metering.photos", value: { required: value }, latestVersion: writes.length }]),
    set: async (input: { value: { required: boolean }; expectedVersion: number }) => {
      writes.push({ required: input.value.required, expectedVersion: input.expectedVersion });
      value = input.value.required;
    },
  };
  return { api: { config } as unknown as Api, writes };
}

describe("pausePhotoRule", () => {
  it("switches the rule off and back on once", async () => {
    const { api, writes } = fakeApi(true);
    const restore = await pausePhotoRule(api);
    await restore();
    await restore();
    expect(writes).toEqual([{ required: false, expectedVersion: 0 }, { required: true, expectedVersion: 1 }]);
  });

  it.each([false, null])("leaves a rule that is off or absent alone (%s)", async (required) => {
    const { api, writes } = fakeApi(required);
    await (await pausePhotoRule(api))();
    expect(writes).toEqual([]);
  });
});
