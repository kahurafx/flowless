import { beforeEach, describe, expect, it, vi } from "vitest";
import { READING_START } from "./reading-state";

/* The portal's reading action (M-03, M-04, M-11): the photo rule is the server's answer, never a form field. */

const api = vi.hoisted(() => ({
  meters: vi.fn(),
  submit: vi.fn(),
  disputeReading: vi.fn(),
}));

vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/data/portal/session", () => ({
  getLang: async () => "en",
  isOrgCode: () => true,
  portalApi: async () => ({ portal: { readings: { meters: api.meters, submit: api.submit }, bills: { disputeReading: api.disputeReading } } }),
  portalPath: (code: string, path: string) => `/portal/${code}${path}`,
  refusal: () => ({ kind: "unavailable", message: null }),
}));

const { submitReadingAction } = await import("./actions");

const METER = "11111111-1111-4111-8111-111111111111";
const PHOTO = "22222222-2222-4222-8222-222222222222";
const BILL = "33333333-3333-4333-8333-333333333333";

const meters = (photoRequired: boolean) => [{ meterId: METER, accountId: "account", accountNumber: "A-1", dialDigits: 5, lastReading: null, photoRequired }];
const send = (extra: Record<string, string> = {}) => {
  const form = new FormData();
  for (const [name, value] of Object.entries({ orgCode: "MAJISAFI", meter: METER, value: "123", ...extra })) form.set(name, value);
  return submitReadingAction(READING_START, form);
};

describe("submitReadingAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.submit.mockResolvedValue({ reference: null, status: "received" });
    api.disputeReading.mockResolvedValue({ reference: "R-1", status: "under_review", outsideWindow: false });
  });

  it("sends nothing without a photo when the rule is on, whatever the form claims", async () => {
    api.meters.mockResolvedValue(meters(true));
    const state = await send({ photoRequired: "false" });
    expect(state.fields.photo).toBeTruthy();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it("sends the photo's id when there is one", async () => {
    api.meters.mockResolvedValue(meters(true));
    const state = await send({ photoFileId: PHOTO });
    expect(state.sent).not.toBeNull();
    expect(api.submit).toHaveBeenCalledWith(expect.objectContaining({ photoFileId: PHOTO, value: 123 }));
  });

  it("takes a reading without a photo when the rule is off", async () => {
    api.meters.mockResolvedValue(meters(false));
    const state = await send();
    expect(state.sent).not.toBeNull();
    expect(api.submit).toHaveBeenCalledOnce();
  });

  it.each([true, false])("asks for a photo on a bill dispute (rule on: %s)", async (rule) => {
    api.meters.mockResolvedValue(meters(rule));
    const state = await send({ billId: BILL });
    expect(state.fields.photo).toBeTruthy();
    expect(api.disputeReading).not.toHaveBeenCalled();
    expect((await send({ billId: BILL, photoFileId: PHOTO })).sent).not.toBeNull();
  });

  it("asks only for the meter when none is picked and the rule is off", async () => {
    api.meters.mockResolvedValue(meters(false));
    const state = await send({ meter: "" });
    expect(state.fields.meter).toBeTruthy();
    expect(state.fields.photo).toBeUndefined();
  });
});
