import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotSummary, WindowState } from "@mcbot/protocol";
import { useStore } from "@/store/useStore";
import GuiWindow from "./GuiWindow";
import { selectManualWindow } from "./guiWindowState";

vi.mock("@/store/useStore", async (importOriginal) => {
  const { useStore: store } = await importOriginal<typeof import("@/store/useStore")>();
  return { useStore: Object.assign((select: (state: ReturnType<typeof store.getState>) => unknown) => select(store.getState()), store) };
});
vi.mock("@/lib/engine", () => ({ cmd: { window: { close: vi.fn() } } }));
vi.mock("@/components/ui/Modal", () => ({
  default: ({ title, footer }: { title: string; footer: ReactNode }) => createElement("section", null, title, footer),
}));

const bot = { id: "test", username: "player", online: true } as BotSummary;
const render = () => renderToStaticMarkup(createElement(GuiWindow, { bot }));
const current = () => selectManualWindow(useStore.getState().windows, bot);
const { setWindow } = useStore.getState();
afterEach(() => useStore.setState({ windows: {} }));

const baseWin: WindowState = {
  id: 1,
  type: "minecraft:chest",
  title: "测试箱子",
  slotCount: 54,
  inventoryStart: 54,
  slots: [],
};

describe("GuiWindow", () => {
  it.each(["脚本：导航", "JS：测试", "菜单探查"])("自动窗口 %s 不渲染弹窗或提示条，保留槽位快照", (automatedBy) => {
    setWindow(bot.id, { ...baseWin, automated: true, automatedBy }, "open");
    expect(render()).toBe("");
    setWindow(bot.id, { ...baseWin, title: "刷新" }, "update");
    expect(useStore.getState().windows[bot.id]).toMatchObject({ title: "刷新", automated: true, automatedBy });
    expect(render()).toBe("");
    setWindow(bot.id, { ...baseWin, automated: true, title: "子菜单" }, "open");
    expect(render()).toBe("");
  });

  it("手动开窗可操作，切入同编号自动窗口时立即消失，再手动打开时重新显示", () => {
    setWindow(bot.id, baseWin, "open");
    const first = current()?.openSerial;
    expect(render()).toContain("先收起");
    setWindow(bot.id, { ...baseWin, title: "刷新" }, "update");
    expect(current()?.openSerial).toBe(first);
    setWindow(bot.id, { ...baseWin, automated: true }, "open");
    expect(render()).toBe("");
    setWindow(bot.id, { ...baseWin, automated: false }, "open");
    expect(current()?.openSerial).not.toBe(first);
    expect(render()).toContain("关闭界面");
  });

  it("重连快照、旧引擎用户名键和不同账号互不干扰", () => {
    setWindow(bot.username, baseWin);
    expect(render()).toContain(baseWin.title);
    setWindow(bot.id, { ...baseWin, automatedBy: "脚本：导航" });
    setWindow("another", baseWin);
    expect(render()).toBe("");
    expect(selectManualWindow(useStore.getState().windows, { ...bot, id: "another" })?.title).toBe(baseWin.title);
  });

  it("忽略错误编号或已关闭窗口的迟到刷新", () => {
    setWindow(bot.id, { ...baseWin, automated: true }, "open");
    setWindow(bot.id, { ...baseWin, id: 2 }, "update");
    expect(render()).toBe("");
    setWindow(bot.id, null);
    setWindow(bot.id, baseWin, "update");
    expect(render()).toBe("");
  });
});
