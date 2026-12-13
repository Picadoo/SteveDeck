import { expect, it, vi } from "vitest";
import { createViewerControls } from "./viewerControls";

it("保持摇杆疾跑时松开跳跃，暂停仍会释放移动，再次向前能重新触发", () => {
  const send = vi.fn();
  const controls = createViewerControls(send);
  controls.vector({ x: 0, y: 0 });
  controls.vector({ x: 0, y: -1 });
  controls.vector({ x: 0.1, y: -0.9 });
  controls.jump(true);
  controls.jump(false);
  controls.release();
  controls.release();
  controls.vector({ x: 0, y: -1 });
  expect(send.mock.calls.map(([states]) => states)).toEqual([
    { forward: true, sprint: true }, { jump: true }, { jump: false },
    { forward: false, sprint: false }, { forward: true, sprint: true },
  ]);
});

it("多个来源按住同一个方向，仅在最后一个来源松开时释放", () => {
  const send = vi.fn();
  const controls = createViewerControls(send);
  controls.keyboard("left", true);
  controls.vector({ x: -0.5, y: -0.5 });
  controls.keyboard("left", false);
  controls.keyboard("jump", true);
  controls.jump(true);
  controls.vector({ x: 0, y: 0 });
  controls.jump(false);
  controls.release();
  controls.keyboard("jump", false);
  expect(send.mock.calls.map(([states]) => states)).toEqual([
    { left: true }, { forward: true }, { jump: true }, { left: false, forward: false }, { jump: false },
  ]);
});
