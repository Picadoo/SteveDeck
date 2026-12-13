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

test("固定皮肤地址只解析一次，地址变更重新校验，异常玩家数据不阻塞下一帧", context => {
  const { advance, bot, connect } = setup(context);
  const { join, packets } = connect();
  const original = globalThis.URL;
  const url = "https://textures.minecraft.net/texture/first";
  const parsed = [];
  globalThis.URL = class extends original {
    constructor(input, ...args) {
      super(input, ...args);
      if (String(input).includes("/texture/")) parsed.push(input);
    }
  };
  context.after(() => { globalThis.URL = original; });
  bot.players.Owner = { skinData: { url } };
  bot.entities[2] = { id: 2, type: "player", username: "Owner", position: { x: 2, y: 64, z: 1 } };
  join();
  advance(1000);
  assert.deepEqual(parsed, [url]);
  assert.equal(packets("frame")[0].a[0][9], 1);
  const changed = "https://textures.minecraft.net/texture/second";
  bot.players.Owner.skinData.url = changed;
  advance(500);
  assert.deepEqual(parsed, [url, changed]);
  bot.players.Owner = { get skinData() { throw Error("unavailable"); } };
  bot.players.Other = { skinData: { url: "https://invalid.example/texture/other" } };
  bot.entities[3] = { ...bot.entities[2], id: 3, username: "Other" };
  advance(100);
  assert.equal(packets("frame").at(-1).a[0][9], 0);
  assert.equal(parsed.at(-1), bot.players.Other.skinData.url);
  bot.players.Other.skinData.url = changed;
  advance(100);
  assert.equal(packets("frame").at(-1).a[0][9], 1);
  assert.equal(parsed.at(-1), changed);
});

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

test("跨区后脚下列延迟出现且没有加载通知，站着不动也能补齐，已发列不重传", context => {
  const { advance, bot, column, connect } = setup(context);
  const { join, chunks, events, packets } = connect();
  let available = false;
  let reads = 0;
  bot.world.getColumn = (cx, cz) => {
    if (cx !== -3 || cz !== 2) return column;
    reads++;
    return available ? column : null;
  };
  join();
  advance(300);
  events.length = 0;
  bot.entity.position = { x: -32.1, y: 65, z: 33 };
  advance(300);
  assert.ok(!chunks().some(([cx, cz]) => cx === -3 && cz === 2));
  available = true;
  advance(1000);
  assert.deepEqual(chunks().filter(([cx, cz]) => cx === -3 && cz === 2), [[-3, 2, 0]]);
  assert.equal(new Set(chunks().map(String)).size, chunks().length);
  const hits = reads;
  advance(3000);
  assert.equal(reads, hits);
  assert.equal(packets("init").length, 0);
});

test("初次打包失败不清空上一份地图，脚下的晚到列优先于外围积压", context => {
  const { advance, bot, column, connect } = setup(context);
  const { join, socket, chunks, events, packets } = connect();
  delete socket.conn.writeBuffer;
  let loaded = false;
  bot.world.getColumn = (cx, cz) => cx === 0 && cz === 0 && !loaded ? undefined : column;
  join(7);
  advance(95);
  assert.equal(chunks().length, 1);
  events.length = 0;
  loaded = true;
  bot.emit("chunkColumnLoad", { x: 0, z: 0 });
  advance(100);
  assert.deepEqual(chunks()[0], [0, 0, 0]);
  events.length = 0;
  bot.world.getColumn = (cx, cz) => cx === 0 && cz === 0 ? { ...column, minY: 90000 } : column;
  bot.emit("chunkColumnLoad", { x: 0, z: 0 });
  advance(110);
  assert.deepEqual(packets("unload"), []);
  bot.world.getColumn = () => column;
  advance(550);
  assert.ok(chunks().some(([cx, cz]) => cx === 0 && cz === 0));
});

test("限速时缺列不消耗发送名额，离开范围或暂停后停止补查", context => {
  const { advance, bot, column, connect } = setup(context);
  const { socket, join, chunks } = connect();
  delete socket.conn.writeBuffer;
  let missingReads = 0;
  bot.world.getColumn = (cx, cz) => {
    if (Math.abs(cx) > 1 || Math.abs(cz) > 1) return column;
    missingReads++;
    return null;
  };
  join();
  advance(1900);
  assert.equal(chunks().length, 16);
  assert.ok(missingReads > 9 && missingReads < 50);
  socket.emit("viewer:pause");
  const pausedReads = missingReads;
  advance(2000);
  assert.equal(missingReads, pausedReads);
  socket.emit("viewer:resume");
  advance(200);
  assert.ok(missingReads > pausedReads);
  bot.entity.position.x = -161;
  advance(200);
  const previousReads = missingReads;
  advance(4000);
  assert.equal(missingReads, previousReads);
  assert.equal(chunks().length, 16 + 25);
});

test("区块写入也占用传输层，恢复时先切换到最新位置，再继续同一批地图", context => {
  const { advance, bot, connect } = setup(context);
  const { socket, join, chunks } = connect();
  const transport = socket.conn.transport = Object.assign(new EventEmitter(), socket.conn.transport);
  socket.on("viewer:chunk", () => {
    transport.writable = false;
    setTimeout(() => {
      transport.writable = true;
      transport.emit("ready");
    }, 70);
  });
  join();
  advance(30);
  bot.entity.position.x = 320;
  advance(55);
  assert.deepEqual(chunks(), [[0, 0, 0], [20, 0, 0]]);
  advance(2500);
  assert.equal(chunks().length, 26);
  assert.equal(new Set(chunks().map(String)).size, 26);
  assert.equal(transport.listenerCount("ready"), 0);
});

test("区块和位置帧各占用 135ms 时，排队的地图与移动中的坐标都持续更新", context => {
  const { advance, bot, connect } = setup(context);
  const { socket, join, chunks, packets } = connect();
  const transport = socket.conn.transport = Object.assign(new EventEmitter(), socket.conn.transport);
  const occupy = () => {
    assert.equal(transport.writable, true);
    transport.writable = false;
    setTimeout(() => {
      transport.writable = true;
      transport.emit("ready");
    }, 135);
  };
  socket.on("viewer:chunk", occupy);
  socket.on("viewer:frame", occupy);
  join(7);
  for (let tick = 0; tick < 30; tick++) {
    bot.entity.position.x += 0.4;
    advance(100);
    assert.ok(transport.listenerCount("ready") <= 1);
  }
  const positions = packets("frame").map(packet => packet.s[0]);
  assert.ok(positions.at(-1) >= 10, `最后位置 ${positions.at(-1)}，实际位置 12`);
  assert.ok(chunks().length >= 8, `仅发出 ${chunks().length} 列`);
  assert.equal(new Set(chunks().map(String)).size, chunks().length);
  socket.emit("viewer:leave");
  assert.equal(transport.listenerCount("ready"), 0);
});

test("忙时缩短视距，连接恢复后不再发送旧范围里的脏列", context => {
  const { advance, bot, connect } = setup(context);
  const { socket, join, chunks, packets, events } = connect();
  const transport = socket.conn.transport = Object.assign(new EventEmitter(), socket.conn.transport);
  join(7);
  advance(1500);
  events.length = 0;
  transport.writable = false;
  bot.emit("chunkColumnLoad", { x: 112, z: 0 });
  socket.emit("viewer:setDist", { viewDistance: 2 });
  transport.writable = true;
  transport.emit("ready");
  advance(50);
  assert.deepEqual(chunks(), []);
  assert.ok(packets("unload").flat().some(([cx, cz]) => cx === 7 && cz === 0));
});

test("持续方块更新与跑图共享慢连接，地形、增量和坐标都能推进", context => {
  const { advance, bot, connect } = setup(context);
  const { socket, join, chunks, packets } = connect();
  const transport = socket.conn.transport = Object.assign(new EventEmitter(), socket.conn.transport);
  const occupy = () => {
    assert.equal(transport.writable, true);
    transport.writable = false;
    setTimeout(() => {
      transport.writable = true;
      transport.emit("ready");
    }, 135);
  };
  for (const name of ["viewer:chunk", "viewer:frame", "viewer:blocks"]) socket.on(name, occupy);
  join(7);
  for (let tick = 0; tick < 40; tick++) {
    bot.entity.position.x += 0.3;
    block(bot, 1, 64, 0, tick % 2 ? "stone" : "dirt");
    advance(100);
  }
  assert.ok(packets("frame").at(-1).s[0] >= 10, `坐标停在 ${packets("frame").at(-1).s[0]}`);
  assert.ok(chunks().length >= 4, `仅发出 ${chunks().length} 列`);
  assert.ok(packets("blocks").length >= 4, `仅发出 ${packets("blocks").length} 批增量`);
});

test("加入时阻塞，在下一次定时帧之前的可写窗口初始化，切世界和退出取消旧等待", context => {
  const { advance, bot, connect } = setup(context);
  const { socket, join, packets } = connect();
  const transport = socket.conn.transport = Object.assign(new EventEmitter(), socket.conn.transport);
  transport.writable = false;
  join();
  advance(230);
  assert.equal(packets("init").length, 0);
  transport.writable = true;
  transport.emit("ready");
  advance(15);
  assert.equal(packets("init").length, 1);
  transport.writable = false;
  advance(100);
  bot.emit("respawn");
  assert.equal(transport.listenerCount("ready"), 0);
  advance(100);
  socket.emit("disconnect");
  assert.equal(transport.listenerCount("ready"), 0);
});

test("移动帧长期占用传输层时，在 ready 窗口补发区块，暂停、离开时释放监听", context => {
  const { advance, bot, connect } = setup(context);
  const { socket, join, chunks } = connect();
  const transport = socket.conn.transport = Object.assign(new EventEmitter(), socket.conn.transport);
  socket.on("viewer:frame", () => {
    transport.writable = false;
    setTimeout(() => {
      transport.writable = true;
      transport.emit("ready");
    }, 95);
  });
  join();
  for (let frame = 0; frame < 8; frame++) {
    bot.entity.position.x++;
    advance(100);
    assert.ok(transport.listenerCount("ready") <= 1);
  }
  assert.equal(chunks().length, 25);
  bot.entity.position.x = 1600;
  advance(110);
  socket.emit("viewer:pause");
  assert.equal(transport.listenerCount("ready"), 0);
  advance(150);
  assert.equal(chunks().length, 25);
  socket.emit("viewer:resume");
  advance(200);
  assert.deepEqual(chunks()[25], [100, 0, 0]);
  socket.emit("viewer:leave");
  assert.equal(transport.listenerCount("ready"), 0);
});

test("整列发完后连续移动也能推送方块变化，暂停时清理待发送监听", context => {
  const { advance, bot, connect } = setup(context);
  const { socket, join, chunks, packets } = connect();
  const transport = socket.conn.transport = Object.assign(new EventEmitter(), socket.conn.transport);
  join();
  advance(300);
  assert.equal(chunks().length, 25);
  socket.on("viewer:frame", () => {
    transport.writable = false;
    setTimeout(() => {
      transport.writable = true;
      transport.emit("ready");
    }, 95);
  });
  bot.entity.position.x++;
  advance(100);
  block(bot, 1, 64, 0);
  for (let frame = 0; frame < 4; frame++) {
    bot.entity.position.x++;
    advance(100);
  }
  assert.equal(packets("blocks").length, 1);
  block(bot, 2, 64, 0);
  advance(55);
  socket.emit("viewer:pause");
  assert.equal(transport.listenerCount("ready"), 0);
  advance(100);
  assert.equal(packets("blocks").length, 1);
  socket.emit("viewer:resume");
  advance(200);
  assert.deepEqual(chunks().slice(25), [[0, 0, 0]]);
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
