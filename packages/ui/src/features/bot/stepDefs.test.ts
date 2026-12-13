import { describe, expect, it } from "vitest";
import { SCRIPT_DO_TYPES, SCRIPT_TRIGGER_TYPES } from "@mcbot/protocol";
import { STEP_MAP, STEP_TYPES, TRIGGER_TYPES } from "./stepDefs";

describe("use_item step display", () => {
  const useItem = STEP_MAP.use_item;

  it("keeps the original label and fields for ordinary use", () => {
    expect(useItem.label).toBe("使用手持物品");
    expect(useItem.fields).toEqual([]);
    expect(useItem.describe?.({ do: "use_item" })).toBeUndefined();
  });

  it("shows all targets and clicks in order without changing the batch", () => {
    const step = {
      do: "use_item",
      batch: { items: ["物品乙", "物品甲"], buttons: ["按钮乙", "按钮甲"] },
    };
    const original = structuredClone(step);
    const description = useItem.describe?.(step);
    expect(description?.label).toBe("批量使用物品");
    expect(description?.detail).toContain("物品乙、物品甲");
    expect(description?.detail).toContain("按序点击按钮 按钮乙 → 按钮甲");
    expect(step).toEqual(original);
  });

  it.each([{ items: ["物品甲"] }, { items: ["物品甲"], buttons: [] }])(
    "omits the click sequence when there are no buttons",
    (batch) => {
      const description = useItem.describe?.({ do: "use_item", batch });
      expect(description?.detail).toContain("物品甲");
      expect(description?.detail).not.toContain("按序点击");
    },
  );

  it.each([
    null,
    { items: ["物品甲"], buttons: "按钮甲" },
    { items: Array.from({ length: 33 }, (_, index) => `物品${index}`) },
    { items: ["物品甲"], buttons: ["甲", "乙", "丙", "丁", "戊"] },
  ])("directs malformed batch data to JSON mode", (batch) => {
    expect(useItem.describe?.({ do: "use_item", batch })?.detail).toContain("检查 batch");
  });
});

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
