import { describe, expect, it } from "vitest";
import { MESSAGE_MOVES, MESSAGE_STATES, canMoveMessage } from "./communications";
import { MODULE_KEYS } from "./modules";
import { PERMISSIONS } from "./permissions";

describe("communications vocabulary", () => {
  it("is a licensable module with read and send permissions", () => {
    expect(MODULE_KEYS).toContain("communications");
    expect(PERMISSIONS).toContain("communications:read");
    expect(PERMISSIONS).toContain("communications:send");
  });

  it("moves messages forward only: delivered is final, a failure can be queued again", () => {
    expect(Object.keys(MESSAGE_MOVES).sort()).toEqual([...MESSAGE_STATES].sort());
    expect(canMoveMessage("queued", "submitted")).toBe(true);
    expect(canMoveMessage("submitted", "delivered")).toBe(true);
    expect(canMoveMessage("failed", "queued")).toBe(true);
    expect(canMoveMessage("delivered", "failed")).toBe(false);
    expect(canMoveMessage("queued", "delivered")).toBe(false);
  });
});
