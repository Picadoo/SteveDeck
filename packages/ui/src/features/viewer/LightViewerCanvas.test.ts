import { EventEmitter } from "node:events";
import { deflateRawSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import LightViewerCanvas, { type LightViewerCanvasProps } from "./LightViewerCanvas";
import { VoxelWorldStore } from "./mesher";

type Effect = () => void | (() => void);
const refs: Array<{ current: unknown }> = [];
const effects: Array<{ deps: unknown[]; cleanup?: ReturnType<Effect> }> = [];
const pending: Array<() => void> = [];
let refIndex = 0;
let effectIndex = 0;
const setState = vi.fn();
function createSocket() {
  return Object.assign(new EventEmitter(), { connected: true, connect: vi.fn(), disconnect: vi.fn() });
}
let socket = createSocket();
const worker = {
  postMessage: vi.fn(), terminate: vi.fn(),
  onerror: () => {}, onmessageerror: () => {}, onmessage: (_event: { data: unknown }) => {},
};
const renderer = {
  setFlatColorMode: vi.fn(), setSelectedTarget: vi.fn(), loadAtlas: vi.fn(), dispose: vi.fn(),
  clearWorld: vi.fn(), updateSelf: vi.fn(), setPaused: vi.fn(),
  centerRay: vi.fn(() => ({ ox: 1, oy: 64, oz: 1, dx: 0, dy: 0, dz: 1 })),
  pickEntityCenter: vi.fn(), removeSection: vi.fn(),
};
vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => [initial, setState],
  useRef: (current: unknown) => refs[refIndex++] ??= { current },
  useEffect: (effect: Effect, deps: unknown[]) => {
    const index = effectIndex++;
    const previous = effects[index];
    if (previous && deps.every((dep, key) => Object.is(dep, previous.deps[key]))) return;
    previous?.cleanup?.();
    pending.push(() => { effects[index] = { deps, cleanup: effect() }; });
  },
}));
vi.mock("socket.io-client", () => ({ io: () => socket }));
vi.mock("./meshWorker?worker", () => ({ default: vi.fn(() => worker) }));
vi.mock("./renderer", () => ({ LightWebGLRenderer: vi.fn(() => renderer) }));

function mountViewer(initial: Partial<LightViewerCanvasProps> = {}) {
  vi.stubGlobal("window", new EventTarget());
  const props: LightViewerCanvasProps = {
    connUrl: "http://127.0.0.1", token: "test", botId: "viewer", firstPerson: false,
    viewDist: 7, flatColor: false, reloadKey: 0, ...initial,
  };
  const update = (changes: Partial<LightViewerCanvasProps>) => {
    refIndex = effectIndex = 0;
    const view = LightViewerCanvas(Object.assign(props, changes));
    view.props.children[0].ref.current ??= new EventTarget();
    for (const run of pending.splice(0)) run();
  };
  update({});
  return update;
}

function unmountViewer() {
  for (const effect of effects) effect.cleanup?.();
  effects.length = 0;
  refs.length = 0;
  pending.length = 0;
}

afterEach(() => {
  unmountViewer();
  socket.removeAllListeners();
  socket = createSocket();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("暂停时错过应用唤醒，切回可见视角会重新连接并使用最新视距", () => {
  vi.useFakeTimers();
  const update = mountViewer({ paused: true });
  const join = vi.fn();
  socket.on("viewer:join", join);
  socket.connected = false;
  window.dispatchEvent(new Event("stevedeck:resume"));
  expect(socket.connect).not.toHaveBeenCalled();
  update({ paused: false, viewDist: 5 });
  expect(renderer.setPaused).toHaveBeenLastCalledWith(false);
  expect(socket.connect).toHaveBeenCalledTimes(1);
  socket.connected = true;
  socket.emit("connect");
  expect(join).toHaveBeenCalledTimes(1);
  expect(join).toHaveBeenCalledWith({ botId: "viewer", viewDistance: 5 }, expect.any(Function));
  expect(vi.getTimerCount()).toBe(0);
});

it("弱网唤醒后再次暂停，旧复查不能重连或重建画布", () => {
  vi.useFakeTimers();
  const update = mountViewer();
  socket.connected = false;
  window.dispatchEvent(new Event("stevedeck:resume"));
  expect(socket.connect).toHaveBeenCalledTimes(1);
  update({ paused: true });
  setState.mockClear();
  vi.advanceTimersByTime(3000);
  expect(socket.connect).toHaveBeenCalledTimes(1);
  expect(setState).not.toHaveBeenCalled();
});

it("应用回前台漏发可见事件时，唤醒同时恢复渲染和推流", () => {
  vi.useFakeTimers();
  const page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", page);
  mountViewer();
  const resume = vi.fn();
  socket.on("viewer:resume", resume);
  page.hidden = true;
  page.dispatchEvent(new Event("visibilitychange"));
  expect(renderer.setPaused).toHaveBeenLastCalledWith(true);
  page.hidden = false;
  window.dispatchEvent(new Event("stevedeck:resume"));
  expect(resume).toHaveBeenCalledTimes(1);
  expect(renderer.setPaused).toHaveBeenLastCalledWith(false);
  unmountViewer();
  expect(vi.getTimerCount()).toBe(0);
  window.dispatchEvent(new Event("stevedeck:resume"));
  page.dispatchEvent(new Event("visibilitychange"));
  expect(renderer.setPaused).toHaveBeenCalledTimes(2);
});

it("页面隐藏或鉴权被拒时，取消暂停不会强制重连", () => {
  const page = Object.assign(new EventTarget(), { hidden: true });
  vi.stubGlobal("document", page);
  const update = mountViewer({ paused: true });
  socket.connected = false;
  update({ paused: false });
  expect(socket.connect).not.toHaveBeenCalled();
  socket.emit("connect_error", new Error("unauthorized"));
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  update({ paused: true });
  update({ paused: false });
  expect(socket.connect).not.toHaveBeenCalled();
});

it("主通道先报告新世代，旧视角稍后结束也会补订阅一次", () => {
  const update = mountViewer({ connEpoch: 3 });
  const join = vi.fn((_payload, ack) => ack({ ok: true }));
  socket.on("viewer:join", join);
  socket.emit("connect");
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  update({ connEpoch: 4, viewDist: 6 });
  expect(join).toHaveBeenCalledTimes(1);
  socket.emit("viewer:ended");
  expect(join).toHaveBeenCalledTimes(2);
  expect(join.mock.calls[1][0]).toEqual({ botId: "viewer", viewDistance: 6 });
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  expect(setState).toHaveBeenLastCalledWith("ready");
  socket.emit("viewer:ended");
  expect(join).toHaveBeenCalledTimes(2);
  expect(setState).toHaveBeenLastCalledWith("机器人已离线");
});

it("弱网下旧订阅失败回执不能覆盖后一次恢复成功的画面", () => {
  const update = mountViewer({ connEpoch: 1 });
  const join = vi.fn();
  socket.on("viewer:join", join);
  socket.emit("connect");
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  socket.emit("viewer:ended");
  update({ connEpoch: 2 });
  update({ connEpoch: 3 });
  expect(join).toHaveBeenCalledTimes(3);
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  join.mock.calls[2][1]({ ok: true });
  setState.mockClear();
  join.mock.calls[1][1]({ ok: false, error: "旧订阅已失效" });
  expect(setState).not.toHaveBeenCalled();
});

it("断线期间错过离线事件，重连订阅失败后随新世代恢复", () => {
  const update = mountViewer({ connEpoch: 1 });
  const join = vi.fn();
  socket.on("viewer:join", join);
  socket.emit("connect");
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  socket.connected = false;
  socket.emit("disconnect");
  socket.connected = true;
  socket.emit("connect");
  join.mock.calls[1][1]({ ok: false, error: "机器人已离线" });
  expect(setState).toHaveBeenLastCalledWith("机器人已离线");
  update({ connEpoch: 2 });
  expect(join).toHaveBeenCalledTimes(3);
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  expect(setState).toHaveBeenLastCalledWith("ready");
});

it("同一连接跨机器人进服世代后，损坏区块仍可重试一次", () => {
  const update = mountViewer({ connEpoch: 1 });
  const join = vi.fn();
  socket.on("viewer:join", join);
  socket.emit("connect");
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  worker.onmessage({ data: { type: "chunkError", epoch: 1 } });
  expect(join).toHaveBeenCalledTimes(2);
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  socket.emit("viewer:ended");
  update({ connEpoch: 2 });
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  worker.onmessage({ data: { type: "chunkError", epoch: 3 } });
  expect(join).toHaveBeenCalledTimes(4);
});

it("切账号后旧连接释放监听，延迟恢复回执不再影响新账号", () => {
  const update = mountViewer({ connEpoch: 1 });
  const previous = socket;
  const join = vi.fn();
  previous.on("viewer:join", join);
  previous.emit("connect");
  previous.emit("viewer:ended");
  update({ connEpoch: 2 });
  const lateAck = join.mock.calls[1][1];
  socket = createSocket();
  update({ botId: "next", token: "new", connEpoch: 1 });
  socket.emit("connect");
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  setState.mockClear();
  lateAck({ ok: false, error: "旧账号已离线" });
  expect(setState).not.toHaveBeenCalled();
  expect(previous.listenerCount("viewer:frame")).toBe(0);
  expect(previous.listenerCount("viewer:ended")).toBe(0);
  expect(previous.disconnect).toHaveBeenCalledTimes(1);
});

it.each(["暂停", "断线", "离线", "重新初始化", "Worker 降级"])("%s时取消在途拾取，不触发旧目标的右键交互", async reason => {
  vi.useFakeTimers();
  const onPick = vi.fn();
  const update = mountViewer({ firstPerson: true, onPick });
  socket.emit("connect");
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  renderer.pickEntityCenter.mockReturnValueOnce({ id: 7, t: 2, dist: 2, name: "old", kind: 1, x: 1, y: 64, z: 3 });
  update({ pickCenterReq: { seq: 1, mode: "quickUse" } });
  expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "raycast", epoch: 1 }));
  if (reason === "暂停") update({ paused: true });
  if (reason === "断线") {
    socket.connected = false;
    socket.emit("disconnect");
  }
  if (reason === "离线") socket.emit("viewer:ended");
  if (reason === "重新初始化") socket.emit("viewer:init", { palette: new Uint8Array(24) });
  if (reason === "Worker 降级") worker.onerror();
  vi.advanceTimersByTime(151);
  await Promise.resolve();
  expect(onPick).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("弱网重连等待初始化期间不拾取旧世界，新世界正常响应准心", async () => {
  const onPick = vi.fn();
  const update = mountViewer({ firstPerson: true, onPick });
  socket.emit("connect");
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  socket.connected = false;
  socket.emit("disconnect");
  socket.connected = true;
  socket.emit("connect");
  update({ pickCenterReq: { seq: 1, mode: "quickUse" } });
  expect(renderer.centerRay).not.toHaveBeenCalled();
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  update({ pickCenterReq: { seq: 2, mode: "quickUse" } });
  worker.onmessage({ data: { type: "raycastResult", epoch: 2, reqId: 1, hit: null } });
  await Promise.resolve();
  expect(onPick).toHaveBeenCalledTimes(1);
  expect(onPick).toHaveBeenCalledWith(null, "quickUse");
});

it("Worker 降级等待新世界期间，旧流残包不会触发重复订阅", () => {
  mountViewer();
  const join = vi.fn();
  socket.on("viewer:join", join);
  socket.emit("connect");
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  worker.onmessageerror();
  socket.emit("viewer:chunk", new Uint8Array(0));
  expect(join).toHaveBeenCalledTimes(2);
});

it("降级后可接收非对齐的方块更新", () => {
  mountViewer();
  worker.onerror();
  socket.emit("connect");
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  socket.emit("viewer:chunk", deflateRawSync(Buffer.alloc(12)));
  const setBlock = vi.spyOn(VoxelWorldStore.prototype, "setBlock");
  const packet = new Uint8Array(18);
  packet.set(new Uint8Array(new Int32Array([1, 64, 1, 1]).buffer), 1);
  socket.emit("viewer:blocks", packet.subarray(1, 17));
  expect(setBlock).toHaveBeenCalledWith(1, 64, 1, 1);
});

it("重初始化复用调色板时也要更新 Worker 世代，后续区块才能成图", () => {
  mountViewer();
  socket.emit("connect");
  socket.emit("viewer:init", { palette: new Uint8Array(24) });
  worker.postMessage.mockClear();
  socket.emit("viewer:init", {});
  socket.emit("viewer:chunk", deflateRawSync(Buffer.alloc(12)));
  expect(worker.postMessage.mock.calls.map(([message]) => [message.type, message.epoch])).toEqual([
    ["reset", 2], ["chunk", 2],
  ]);
});

it("首次成图前 Worker 失败会重新订阅完整地图，降级后不再响应旧 Worker", () => {
  mountViewer({ paused: true });
  const join = vi.fn((_payload, ack) => ack({ ok: true }));
  const pause = vi.fn();
  socket.on("viewer:join", join);
  socket.on("viewer:pause", pause);
  socket.emit("connect");
  const init = { palette: new Uint8Array(24), self: { x: -0.1, y: 64, z: 16 } };
  socket.emit("viewer:init", init);
  socket.emit("viewer:frame", { s: [-1, 64, 17, 0, 0] });
  socket.emit("viewer:frame", { s: [-17, 65, 17, 0, 0] });
  expect(worker.postMessage.mock.calls.filter(([message]) => message.type === "focus")).toEqual([
    [{ type: "focus", epoch: 1, cx: -1, sy: 48, cz: 1 }],
    [{ type: "focus", epoch: 1, cx: -2, sy: 64, cz: 1 }],
  ]);
  worker.onmessage({ data: { type: "chunkError", epoch: 0 } });
  expect(join).toHaveBeenCalledTimes(1);
  worker.onerror();
  worker.onmessageerror();
  worker.onmessage({ data: { type: "chunkError", epoch: 1 } });
  expect(worker.terminate).toHaveBeenCalledTimes(1);
  expect(join).toHaveBeenCalledTimes(2);
  expect(join.mock.calls[1][0]).toEqual({ botId: "viewer", viewDistance: 7 });
  expect(pause).toHaveBeenCalledTimes(2);
  expect(socket.disconnect).not.toHaveBeenCalled();
  const received = vi.spyOn(VoxelWorldStore.prototype, "setChunk");
  socket.emit("viewer:init", init);
  for (let index = 0; index < 225; index++) {
    const column = Buffer.alloc(12);
    column.writeInt32LE(index % 15 - 7);
    column.writeInt32LE(Math.floor(index / 15) - 7, 4);
    socket.emit("viewer:chunk", deflateRawSync(column));
  }
  expect(received).toHaveBeenCalledTimes(225);
  socket.emit("viewer:chunk", new Uint8Array(0));
  socket.emit("viewer:init", init);
  socket.emit("viewer:chunk", new Uint8Array(0));
  expect(join).toHaveBeenCalledTimes(3);
  unmountViewer();
  expect(socket.disconnect).toHaveBeenCalledTimes(1);
});
