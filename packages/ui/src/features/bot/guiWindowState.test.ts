import { describe, expect, it } from "vitest";
import type { WindowState } from "@mcbot/protocol";
import { resolveGuiWindowMode } from "./guiWindowState";

const baseWin: WindowState = {
  id: 1,
  type: "minecraft:chest",
  title: "测试箱子",
  slotCount: 54,
  inventoryStart: 54,
  slots: [],
};

describe("resolveGuiWindowMode", () => {
  it("无窗口时保持 hidden", () => {
    expect(resolveGuiWindowMode(null, true, false)).toBe("hidden");
    expect(resolveGuiWindowMode(undefined, false, true)).toBe("hidden");
  });

  it("脚本/自动任务打开的 GUI 默认展示为非阻塞提示条，只有主动展开才进弹窗", () => {
    const autoWin: WindowState = { ...baseWin, automated: true, automatedBy: "脚本：清仓" };
    expect(resolveGuiWindowMode(autoWin, false, false)).toBe("banner");
    expect(resolveGuiWindowMode(autoWin, false, true)).toBe("banner");
    expect(resolveGuiWindowMode(autoWin, true, false)).toBe("modal");
  });

  it("人工打开的 GUI 默认弹窗，支持临时收起与再次展开", () => {
    const manualWin: WindowState = { ...baseWin, automated: false, automatedBy: null };
    expect(resolveGuiWindowMode(manualWin, false, false)).toBe("modal");
    expect(resolveGuiWindowMode(manualWin, true, true)).toBe("banner");

    // 兼容未带 automated 字段的旧引擎
    expect(resolveGuiWindowMode(baseWin, false, false)).toBe("modal");
    expect(resolveGuiWindowMode(baseWin, false, true)).toBe("banner");
  });
});
