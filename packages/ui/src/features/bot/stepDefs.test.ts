import { describe, expect, it } from "vitest";
import { SCRIPT_DO_TYPES, SCRIPT_TRIGGER_TYPES } from "@mcbot/protocol";
import { STEP_MAP, STEP_TYPES, TRIGGER_TYPES } from "./stepDefs";

describe("stepDefs parity with @mcbot/protocol", () => {
  it("STEP_TYPES covers every SCRIPT_DO_TYPES entry 1-to-1 without duplicates", () => {
    const stepDos = STEP_TYPES.map((s) => s.do);
    expect(new Set(stepDos).size).toBe(stepDos.length);
    expect([...new Set(stepDos)].sort()).toEqual([...SCRIPT_DO_TYPES].sort());
    for (const doType of SCRIPT_DO_TYPES) {
      expect(STEP_MAP[doType]).toBeDefined();
    }
  });

  it("TRIGGER_TYPES covers every SCRIPT_TRIGGER_TYPES entry 1-to-1", () => {
    const triggerTypes = TRIGGER_TYPES.map((t) => t.type);
    expect(new Set(triggerTypes).size).toBe(triggerTypes.length);
    expect([...triggerTypes].sort()).toEqual([...SCRIPT_TRIGGER_TYPES].sort());
  });
});
