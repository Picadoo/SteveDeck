require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { inflateRawSync } = require("node:zlib");
const { getVersionVisualMap } = require("../src/viewer/blockVisuals.ts");

const instances = new Map();
const managerPath = require.resolve("../src/botManager.ts");
const previousManager = require.cache[managerPath];
require.cache[managerPath] = { loaded: true, exports: { botManager: { getInstance: (id) => instances.get(id) } } };
const { registerViewerServer } = require("../src/viewer/viewerServer.ts");
if (previousManager) require.cache[managerPath] = previousManager;
else delete require.cache[managerPath];

function setup(context) {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const advance = (duration) => {
    context.mock.timers.tick(0);
    for (let elapsed = 0; elapsed < duration; elapsed += 5) {
      context.mock.timers.tick(Math.min(duration - elapsed, 5));
    }
  };
  const column = { minY: 0, worldHeight: 256, sections: [] };
  const bot = Object.assign(new EventEmitter(), {
    version: "1.12.2",
    username: "Observer",
    entity: { id: 1, position: { x: 0, y: 64, z: 0 } },
    entities: {},
    players: {},
    world: { getColumn: () => column },
  });
  const inst = { bot };
  const botId = "viewer-session";
  instances.set(botId, inst);
  const namespace = Object.assign(new EventEmitter(), { use() {} });
  registerViewerServer({ get() {} }, { of: () => namespace }, { token: "local-test" });
  const clients = [];
  function connect() {
    const socket = Object.assign(new EventEmitter(), {
      connected: true,
      conn: { readyState: "open", writeBuffer: [], transport: { writable: true, socket: { bufferedAmount: 0 } } },
    });
    clients.push(socket);
    namespace.emit("connection", socket);
    const events = [];
    for (const name of ["init", "chunk", "unload", "blocks", "frame", "ended"]) {
      socket.on(`viewer:${name}`, (data) => events.push({ name, data }));
    }
    const packets = (name) => events.filter((event) => event.name === name).map((event) => event.data);
    const chunks = () => packets("chunk").map((data) => {
      const raw = inflateRawSync(data);
      return [raw.readInt32LE(0), raw.readInt32LE(4), raw.readInt16LE(8)];
    });
    const join = (viewDistance = 2) => {
      let ack;
      socket.emit("viewer:join", { botId, viewDistance }, (result) => { ack = result; });
      assert.deepEqual(ack, { ok: true });
    };
    return { socket, join, events, packets, chunks };
  }
  context.after(() => {
    for (const socket of clients) socket.emit("disconnect");
    instances.delete(botId);
  });
  return { advance, bot, column, inst, connect };
}

function block(bot, x, y, z, name = "stone") {
  bot.emit("blockUpdate", null, { name, position: { x, y, z } });
}

test("同一连接换世界重新发既有 init，取消旧批次和增量，清除实体、UUID 和皮肤记忆", (context) => {
  const { advance, bot, column, connect } = setup(context);
  const { join, events, packets, chunks } = connect();
  const npc = { id: 2, uuid: "same", type: "player", username: "Owner", position: { x: 1, y: 64, z: 1 } };
  bot.entities[2] = npc;
  bot.players.Owner = { skinData: { url: "https://textures.minecraft.net/texture/example" } };
  join();
  advance(0);
  const first = packets("init")[0];
  assert.deepEqual(packets("frame")[0].a[0].slice(8), ["Owner", 1]);
  assert.ok(chunks().length > 0);
  block(bot, 0, 64, 0);
  events.length = 0;
  bot.emit("respawn");
  bot.entity.position = null;
  advance(200);
  assert.deepEqual(events, []);
  bot.entity.position = { x: -0.1, y: 75, z: 32 };
  column.minY = -64;
  column.worldHeight = 384;
  bot.players = {};
  npc.username = "";
  bot.emit("spawn");
  advance(300);
  assert.equal(packets("init").length, 1);
  const next = packets("init")[0];
  assert.deepEqual(Object.keys(next).sort(), Object.keys(first).sort());
  assert.deepEqual([next.minY, next.worldHeight, next.self.x, next.self.z], [-64, 384, -0.1, 32]);
  assert.ok(Buffer.isBuffer(next.palette) && next.skinSig);
  assert.deepEqual(events.slice(0, 2).map((event) => event.name), ["init", "frame"]);
  assert.deepEqual(packets("frame")[0].a[0].slice(8), ["NPC", 0]);
  assert.deepEqual(chunks()[0], [-1, 2, -64]);
  assert.equal(chunks().length, 25);
  assert.ok(chunks().every(([, , minY]) => minY === -64));
  assert.deepEqual(packets("blocks"), []);
  assert.deepEqual(packets("ended"), []);
  npc.username = "Owner";
  advance(100);
  assert.deepEqual(packets("frame").at(-1).a[0].slice(8), ["Owner", 0]);
  for (const event of ["spawn", "respawn"]) {
    events.length = 0;
    bot.emit(event);
    advance(100);
    assert.equal(packets("init").length, 1);
    assert.ok(packets("frame")[0].a);
  }
});

test("暂停及背压期间多次换世界，恢复时只初始化最终世界，离开和重连不泄漏监听", (context) => {
  const { advance, bot, inst, connect } = setup(context);
  const { socket, join, events, packets } = connect();
  join();
  join();
  const names = ["spawn", "respawn", "chunkColumnLoad", "chunkColumnUnload", "blockUpdate", "end"];
  for (const name of names) assert.equal(bot.listenerCount(name), 1);
  events.length = 0;
  socket.emit("viewer:pause");
  bot.emit("respawn");
  socket.emit("viewer:setDist", { viewDistance: 5 });
  bot.emit("spawn");
  advance(300);
  assert.deepEqual(events, []);
  assert.equal(inst._viewerActive, false);
  socket.conn.transport.writable = false;
  socket.emit("viewer:resume");
  bot.emit("respawn");
  bot.entity.position.x = 1600;
  bot.world = { getColumn: () => null };
  bot.game = { minY: -32, height: 320 };
  advance(300);
  assert.deepEqual(events, []);
  assert.equal(inst._viewerDistance, 5);
  socket.conn.transport.writable = true;
  advance(200);
  assert.equal(packets("init").length, 1);
  const init = packets("init")[0];
  assert.deepEqual([init.minY, init.worldHeight, init.self.x], [-32, 320, 1600]);
  socket.emit("viewer:leave");
  for (const name of names) assert.equal(bot.listenerCount(name), 0);
  join();
  bot.emit("spawn");
  bot.emit("end");
  events.length = 0;
  advance(500);
  assert.deepEqual(events, []);
  for (const name of names) assert.equal(bot.listenerCount(name), 0);
});

test("弱网停发所有世界数据，恢复后从最后已发帧计算增删和位移，并按最新中心加载", (context) => {
  const { advance, bot, connect } = setup(context);
  const { socket, join, events, packets, chunks } = connect();
  bot.entities[2] = { id: 2, name: "cow", position: { x: 2, y: 64, z: 0 } };
  join();
  advance(0);
  events.length = 0;
  block(bot, 0, 70, 0);
  socket.conn.transport.writable = false;
  delete bot.entities[2];
  bot.entity.position.x = 320;
  bot.entities[3] = { id: 3, name: "pig", position: { x: 321, y: 64, z: 0 } };
  advance(300);
  socket.conn.writeBuffer.length = 100;
  socket.conn.transport.writable = true;
  advance(200);
  socket.conn.writeBuffer.length = 0;
  socket.conn.transport.socket.bufferedAmount = 1024 * 1024;
  socket.emit("viewer:setDist", { viewDistance: 3 });
  advance(200);
  assert.deepEqual(events, []);
  socket.conn.transport.socket.bufferedAmount = 0;
  advance(500);
  const frame = packets("frame")[0];
  assert.deepEqual(frame.d, [2]);
  assert.equal(frame.a[0][0], 3);
  assert.equal(frame.s[0], 320);
  assert.equal(packets("blocks").length, 0);
  assert.ok(packets("unload").flat().some(([cx, cz]) => cx === 0 && cz === 0));
  assert.deepEqual(chunks()[0], [20, 0, 0]);
  assert.equal(chunks().length, 49);
  assert.ok(chunks().every(([cx, cz]) => Math.abs(cx - 20) <= 3 && Math.abs(cz) <= 3));
});

test("缺失 Socket.IO 内部指标时每帧至多处理一列，已知的拥塞信号仍优先", (context) => {
  const { advance, connect } = setup(context);
  const { socket, join, chunks } = connect();
  delete socket.conn.writeBuffer;
  join();
  advance(90);
  assert.equal(chunks().length, 1);
  socket.emit("viewer:setDist", { viewDistance: 3 });
  advance(0);
  assert.equal(chunks().length, 1);
  socket.conn.transport.socket.bufferedAmount = 1024 * 1024;
  advance(100);
  assert.equal(chunks().length, 1);
  socket.conn = { writeBuffer: [], transport: { writable: true } };
  advance(100);
  assert.equal(chunks().length, 2);
  socket.conn.writeBuffer.length = 100;
  advance(100);
  assert.equal(chunks().length, 2);
  socket.conn = undefined;
  advance(100);
  assert.equal(chunks().length, 3);
});

test("慢连接不阻塞其他看客，暂停和离开时仅按活跃会话的最大视距保留区块", (context) => {
  const { advance, inst, connect } = setup(context);
  const near = connect();
  const far = connect();
  near.join(2);
  far.join(7);
  far.socket.conn.transport.writable = false;
  advance(400);
  assert.equal(near.chunks().length, 25);
  assert.equal(far.chunks().length, 0);
  assert.equal(inst._viewerDistance, 7);
  far.socket.emit("viewer:pause");
  assert.equal(inst._viewerDistance, 2);
  far.socket.emit("viewer:setDist", { viewDistance: 5 });
  assert.equal(inst._viewerDistance, 2);
  near.socket.emit("viewer:leave");
  assert.deepEqual([inst._viewerActive, inst._viewerDistance], [false, 0]);
  far.socket.conn.transport.writable = true;
  far.socket.emit("viewer:resume");
  assert.deepEqual([inst._viewerActive, inst._viewerDistance], [true, 5]);
  advance(0);
  assert.deepEqual(far.chunks()[0], [0, 0, 0]);
});

test("每次发送实体帧都会短暂占用传输层，区块仍能在两帧之间继续发送", (context) => {
  const { advance, bot, connect } = setup(context);
  const { socket, join, chunks } = connect();
  socket.on("viewer:frame", () => {
    socket.conn.transport.writable = false;
    setTimeout(() => { socket.conn.transport.writable = true; }, 10);
  });
  join();
  for (let frame = 0; frame < 6; frame++) {
    bot.entity.position.x++;
    advance(100);
  }
  assert.equal(chunks().length, 25);
});

test("共享批次按会话轮转，缺列和异常也计入上限，单列超时立即让出", (context) => {
  const { advance, bot, column, connect } = setup(context);
  const first = connect();
  const second = connect();
  let now = 0;
  context.mock.method(performance, "now", () => now);
  first.join(7);
  second.join(7);
  let calls = 0;
  bot.world.getColumn = () => {
    calls++;
    now += 8;
    return column;
  };
  advance(0);
  assert.equal(calls, 1);
  assert.deepEqual(first.chunks(), [[0, 0, 0]]);
  advance(15);
  assert.deepEqual(second.chunks(), [[0, 0, 0]]);
  bot.world.getColumn = () => {
    if (++calls % 2) throw new Error("bad column");
    return null;
  };
  advance(15);
  assert.equal(calls, 6);
  first.socket.emit("viewer:pause");
  assert.equal(first.socket.connected, true);
  second.socket.emit("disconnect");
  advance(500);
  assert.equal(calls, 6);
});

test("方块增量去重并保持 16 字节格式，拥塞溢出和列重刷都只补发最新整列", (context) => {
  const { advance, bot, connect } = setup(context);
  const { socket, join, events, chunks, packets } = connect();
  join();
  advance(300);
  events.length = 0;
  block(bot, -1, 65, -2);
  block(bot, -1, 65, -2, "dirt");
  advance(50);
  const buffer = packets("blocks")[0];
  assert.equal(buffer.length, 16);
  assert.deepEqual([0, 4, 8, 12].map((offset) => buffer.readInt32LE(offset)), [
    -1, 65, -2, getVersionVisualMap(bot.version).nameToVisual.get("dirt"),
  ]);
  events.length = 0;
  socket.conn.transport.writable = false;
  for (let index = 0; index < 5000; index++) {
    block(bot, index & 15, index >> 8, (index >> 4) & 15);
  }
  advance(200);
  assert.deepEqual(events, []);
  socket.conn.transport.writable = true;
  advance(200);
  assert.deepEqual(chunks(), [[0, 0, 0]]);
  assert.deepEqual(packets("blocks"), []);
  block(bot, -1, 65, -2);
  for (let index = 0; index < 100; index++) bot.emit("chunkColumnLoad", { x: -16, z: -16 });
  advance(100);
  assert.deepEqual(chunks(), [[0, 0, 0], [-1, -1, 0]]);
  assert.deepEqual(packets("blocks"), []);
  bot.world.getColumn = () => undefined;
  bot.emit("chunkColumnUnload", { x: -16, z: -16 });
  advance(100);
  assert.deepEqual(packets("unload"), [[[-1, -1]]]);
});

test("暂停把未发增量转为重发，脏列多于 128 时移动和缩视距仍卸载全部旧列", (context) => {
  const { advance, bot, inst, connect } = setup(context);
  const { socket, join, events, chunks, packets } = connect();
  join(7);
  advance(1500);
  assert.equal(chunks().length, 225);
  events.length = 0;
  block(bot, 0, 70, 0);
  socket.emit("viewer:pause");
  block(bot, -1, 70, -1);
  socket.emit("viewer:resume");
  advance(100);
  assert.deepEqual(chunks(), [[0, 0, 0], [-1, -1, 0]]);
  assert.deepEqual(packets("blocks"), []);
  events.length = 0;
  socket.emit("viewer:pause");
  for (let cx = -10; cx <= 10; cx++) {
    for (let cz = -10; cz <= 10; cz++) bot.emit("chunkColumnLoad", { x: cx * 16, z: cz * 16 });
  }
  bot.entity.position.x = -1600;
  socket.emit("viewer:setDist", { viewDistance: 2 });
  advance(300);
  assert.deepEqual(events, []);
  socket.emit("viewer:resume");
  advance(300);
  assert.equal(inst._viewerDistance, 2);
  assert.equal(packets("unload").flat().length, 225);
  assert.equal(chunks().length, 25);
  assert.deepEqual(chunks()[0], [-100, 0, 0]);
});
