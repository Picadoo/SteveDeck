import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import type { BotSummary } from "@mcbot/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SimKeys from "./SimKeys";
import { createViewerControls, type SendMovement } from "./viewerControls";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/engine", () => ({ cmd: { control: { set: send } } }));
vi.mock("@/store/useStore", () => ({ useStore: () => true }));
vi.mock("@/adapters", () => ({}));
vi.mock("@/components/ui/Modal", () => ({ getOpenModalCount: () => 0 }));
const cleanups: (() => void)[] = [];
vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()],
  useRef: (current: unknown) => ({ current }),
  useMemo: (create: () => unknown) => create(),
  useCallback: (callback: unknown) => callback,
  useEffect: (start: () => void | (() => void)) => {
    const cleanup = start();
    if (cleanup) cleanups.push(cleanup);
  },
}));

function keys(onMovement?: SendMovement) {
  const byLabel = new Map<string, ReactElement>();
  function collect(node: ReactNode) {
    Children.forEach(node, child => {
      if (!isValidElement(child)) return;
      if (child.props.label) byLabel.set(child.props.label, child);
      else collect(child.props.children);
    });
  }
  collect(SimKeys({ bot: { id: "first", online: true } as BotSummary, keyboardPaused: !!onMovement, onMovement }));
  return (label: string) => byLabel.get(label)!.props;
}

function dispose() {
  for (const cleanup of cleanups.splice(0)) cleanup();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: true }));
});

afterEach(() => {
  dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  send.mockClear();
});

it("切后台后释放方向和姿态，失焦和卸载不会重复释放或操作别的键", () => {
  const key = keys();
  key("W").onDown();
  key("蹲").onClick();
  document.dispatchEvent(new Event("visibilitychange"));
  expect(send).toHaveBeenLastCalledWith("first", { forward: false, sneak: false });
  window.dispatchEvent(new Event("blur"));
  dispose();
  expect(send).toHaveBeenCalledTimes(3);
});

it("快速连跳只从最后一次开始计时，切号立即停止并取消延迟松键", () => {
  const key = keys();
  key("跳").onClick();
  vi.advanceTimersByTime(150);
  key("跳").onClick();
  vi.advanceTimersByTime(75);
  expect(send).toHaveBeenCalledTimes(1);
  dispose();
  expect(send).toHaveBeenLastCalledWith("first", { jump: false });
  vi.advanceTimersByTime(300);
  expect(send).toHaveBeenCalledTimes(2);
});

it("没有任何手动操作，切号不发清理指令", () => {
  keys();
  dispose();
  expect(send).not.toHaveBeenCalled();
});

it("3D 操控占用键盘时，屏幕按键仍能配合摇杆，只有最后一个来源松开才停止", () => {
  const movement = createViewerControls(send);
  const viewer = createViewerControls(movement.keys);
  const key = keys(movement.touch);
  expect(key("W").disabled).toBe(false);
  viewer.vector({ x: 0, y: -0.7 });
  key("W").onDown();
  key("蹲").onClick();
  viewer.release();
  expect(send.mock.calls).toEqual([[{ forward: true }], [{ sneak: true }]]);
  key("W").onUp();
  expect(send).toHaveBeenLastCalledWith({ forward: false });
  dispose();
  expect(send).toHaveBeenLastCalledWith({ sneak: false });
});
