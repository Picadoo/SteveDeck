import type { WindowState } from "@mcbot/protocol";

export type GuiWindowMode = "hidden" | "banner" | "modal";

/**
 * 决定机器人当前 GUI 窗口的前端展示形态：
 * - 无窗口 → hidden
 * - 脚本/自动任务打开（automated=true）→ 默认缩为不挡屏提示条（banner），仅主动点开才进 modal
 * - 人工打开 → 默认弹出 modal，可临时收起为 banner 后再展开
 */
export function resolveGuiWindowMode(
  win: WindowState | null | undefined,
  autoExpanded: boolean,
  manualMinimized: boolean,
): GuiWindowMode {
  if (!win) return "hidden";
  if (win.automated) return autoExpanded ? "modal" : "banner";
  return manualMinimized ? "banner" : "modal";
}
