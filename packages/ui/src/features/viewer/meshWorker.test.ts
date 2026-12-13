import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VoxelWorldStore } from "./mesher";

const worker = {
  onmessage: null as ((event: { data: unknown }) => void) | null,
  postMessage: vi.fn(),
};

function send(type: string, data: Record<string, unknown> = {}, epoch = 1) {
  worker.onmessage?.({ data: { type, epoch, ...data } });
}

function column(cx: number, cz: number, levels: number[]) {
  const raw = Buffer.alloc(12 + levels.length * 7);
  raw.writeInt32LE(cx);
  raw.writeInt32LE(cz, 4);
  raw.writeInt16LE(-64, 8);
  raw.writeUInt16LE(levels.length, 10);
  levels.forEach((sy, index) => {
    const offset = 12 + index * 7;
    raw.writeInt16LE(sy, offset);
    raw.writeUInt16LE(1, offset + 2);
    raw.writeUInt16LE(1, offset + 5);
  });
  send("chunk", { bytes: Uint8Array.from(deflateRawSync(raw)).buffer });
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("self", worker);
  await import("./meshWorker");
  send("reset");
  send("palette", { bytes: new ArrayBuffer(24) });
});

afterEach(() => {
  send("reset");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  worker.postMessage.mockClear();
});

it("跨区时优先建脚下和邻近段，积压远景继续完成，忽略旧世界的中心", () => {
  vi.spyOn(performance, "now").mockReturnValue(0);
  const build = vi.spyOn(VoxelWorldStore.prototype, "buildSectionMesh").mockReturnValue(null);
  column(20, 20, Array.from({ length: 16 }, (_, index) => index * 16));
  column(-3, -1, [-64, -48, -32, -16, 0]);
  column(-2, -1, [-16]);
  send("focus", { cx: 20, sy: 0, cz: 20 });
  send("focus", { cx: -3, sy: -16, cz: -1 });
  send("focus", { cx: 20, sy: 0, cz: 20 }, 0);
  vi.advanceTimersByTime(8);
  const order = build.mock.calls.map(args => args.slice(0, 3));
  expect(order.slice(0, 4)).toEqual([[-3, -16, -1], [-3, 0, -1], [-3, -32, -1], [-2, -16, -1]]);
  expect(order.length).toBe(12);
  vi.runAllTimers();
  expect(build).toHaveBeenCalledTimes(22);
  expect(new Set(worker.postMessage.mock.calls.map(([message]) => message.key)).size).toBe(22);
});

it("只报告当前世界损坏的列，之后仍可处理有效地形", () => {
  vi.spyOn(VoxelWorldStore.prototype, "buildSectionMesh").mockReturnValue(null);
  send("chunk", { bytes: new ArrayBuffer(0) }, 0);
  send("chunk", { bytes: new ArrayBuffer(0) });
  column(-1, 0, [48]);
  vi.runAllTimers();
  expect(worker.postMessage.mock.calls).toEqual([
    [{ type: "chunkError", epoch: 1 }], [{ type: "meshEmpty", epoch: 1, key: "-1,48,0" }],
  ]);
});

it("昂贵网格生成后及时让出，卸载、重载和世界重置不重放过期区块", () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const build = vi.spyOn(VoxelWorldStore.prototype, "buildSectionMesh").mockImplementation(() => {
    now += 12;
    return null;
  });
  column(0, 0, [0, 16, 32]);
  vi.advanceTimersByTime(8);
  expect(build).toHaveBeenCalledTimes(1);
  send("unload", { chunks: [[0, 0]] });
  column(0, 0, [64]);
  vi.runAllTimers();
  expect(build.mock.calls.map(args => args[1])).toEqual([0, 64]);
  column(1, 0, [32]);
  send("reset", {}, 2);
  column(2, 0, [32]);
  vi.runAllTimers();
  expect(build).toHaveBeenCalledTimes(2);
});
