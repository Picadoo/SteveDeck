require("./isolateData.cjs");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const { getHeapStatistics } = require("node:v8");
const { Encoder } = Module.createRequire(require.resolve("socket.io"))("socket.io-parser");

function loadEngine(engineDir = path.resolve(__dirname, "..")) {
  const local = Module.createRequire(path.resolve(engineDir, "package.json"));
  const previous = process.env.TSX_DISABLE_CACHE;
  process.env.TSX_DISABLE_CACHE = "1";
  const load = Module._load;
  let unregister;
  try {
    unregister = require("tsx/cjs/api").register();
    Module._load = function (request, ...args) {
      if (request === "./BotInstance") {
        return class OfflineOnly {
          constructor() { throw Error("unexpected spawn"); }
        };
      }
      if (request === "./adapters") return { getServerAdapter: (config) => config.testAdapter };
      if (request === "./utils/logger" || request === "../utils/logger") return { warn() {}, error() {} };
      return load.call(this, request, ...args);
    };
    return {
      Manager: local("./src/botManager.ts").botManager.constructor,
      status: local("./src/instance/status.js").mixin,
      store: local("./src/rulePacks/store.js"),
    };
  } finally {
    Module._load = load;
    unregister?.();
    if (previous === undefined) delete process.env.TSX_DISABLE_CACHE;
    else process.env.TSX_DISABLE_CACHE = previous;
  }
}

function fleet(engine, count, emit = () => {}) {
  const manager = new engine.Manager();
  manager.io = { sockets: { sockets: { size: 1 } }, engine: { clientsCount: 1 }, emit };
  const instances = Array.from({ length: count }, (_, index) => {
    const config = {
      id: `bot-${index}`, username: "same", host: `host-${index}.invalid`, version: "auto",
      settings: { lite: index % 2 === 1, schedules: [] },
    };
    const instance = {
      ...engine.status, config, io: manager.makeBroadcaster(config.id), _room: config.id,
      spawnedAt: Date.now() - 12_000, _connEpoch: 1, savedLocations: [],
      combatConfig: { enabled: false, range: 4, maxTargets: 2 },
      bot: {
        entity: { position: { x: index, y: 65, z: -0.25 } }, version: "1.20.4",
        health: 20, food: 18, experience: { level: 3 }, player: { ping: 57 },
      },
    };
    manager.configs.push(config);
    manager.configById.set(config.id, config);
    manager.bots.set(config.id, instance);
    return instance;
  });
  return { manager, instances };
}

module.exports = { loadEngine, fleet };

function workload(engine, scenario) {
  const encoder = new Encoder();
  const frames = [];
  let capture = true;
  let result;
  const { manager, instances } = fleet(engine, 100, (event, payload) => {
    const [frame] = encoder.encode({ type: 2, nsp: "/", data: [event, payload] });
    if (capture) frames.push(frame);
  });
  if (scenario.includes("unwatched")) manager.io.sockets.sockets.size = 0;
  if (scenario.includes("packs")) {
    for (const instance of instances) {
      instance.config.settings.rulePackIds = ["first", "second"];
      instance.savedLocations = Array.from({ length: 8 }, (_, index) => ({
        id: String(index), name: `地点${index}`, x: index, y: 64, z: 1, steps: [{ do: "wait" }],
      }));
    }
  }
  let run;
  if (scenario.includes("refresh")) run = () => manager.refreshRulePacks();
  else if (scenario.includes("snapshot")) {
    run = scenario.includes("wire")
      ? () => manager.io.emit("bots:snapshot", { bots: manager.buildSnapshot() })
      : () => { result = manager.buildSnapshot(); };
  } else {
    const moving = scenario.includes("moving");
    for (const instance of instances) instance.updateStatus();
    frames.length = 0;
    run = () => {
      for (const instance of instances) {
        if (moving) instance.bot.entity.position.x++;
        instance.updateStatus();
      }
    };
  }
  run();
  capture = false;
  return {
    run, frames, snapshot: result,
    bytes: frames.reduce((total, frame) => total + Buffer.byteLength(frame), 0),
    times: [], allocations: [],
  };
}

function median(values) {
  assert.ok(values.length);
  return values.sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

function measure(sample, loops) {
  const { run } = sample;
  global.gc();
  const start = process.hrtime.bigint();
  for (let index = 0; index < loops; index++) run();
  sample.times.push(Number(process.hrtime.bigint() - start) / loops / 1000);
  const batch = loops >= 500 ? 8 : 1;
  for (let repeat = 0; repeat < 9; repeat++) {
    const before = getHeapStatistics().used_heap_size;
    for (let index = 0; index < batch; index++) run();
    const delta = getHeapStatistics().used_heap_size - before;
    if (delta >= 0) sample.allocations.push(delta / batch);
  }
}

function benchmark() {
  assert.ok(global.gc, "Run node --expose-gc test/statusPerfBench.cjs [baseline-engine-directory]");
  const engines = process.argv[2] ? [loadEngine(process.argv[2]), loadEngine()] : [loadEngine()];
  const scenarios = [
    ["unwatched", 8000], ["idle", 2000], ["unwatched-refresh", 40],
    ["snapshot", 100], ["snapshot-wire", 60], ["moving-wire", 60],
    ["snapshot-packs", 70], ["snapshot-packs-wire", 35], ["moving-packs-wire", 35],
  ];
  console.log(`${process.version}, 100 bots, 7 alternating rounds, median per batch, heap growth estimated`);
  console.log(`scenario | us | heap B | packets | encoded B (first batch, ${engines.length > 1 ? "baseline -> current" : "current"})`);
  for (const [scenario, loops] of scenarios) {
    if (scenario === "snapshot-packs") {
      for (const engine of engines) {
        for (const id of ["first", "second"]) engine.store.saveRulePack({ id, name: id });
      }
    }
    const samples = engines.map((engine) => workload(engine, scenario));
    const current = samples[samples.length - 1];
    const expectedPackets = scenario === "snapshot-wire" || scenario === "snapshot-packs-wire" ? 1
      : scenario.includes("moving") ? 100 : 0;
    assert.equal(current.frames.length, expectedPackets, scenario);
    if (scenario !== "unwatched-refresh" && samples.length > 1) {
      assert.deepEqual(current.frames, samples[0].frames);
      assert.deepEqual(current.snapshot, samples[0].snapshot);
    }
    for (const sample of samples) {
      for (let index = 0; index < Math.max(40, loops / 2); index++) sample.run();
    }
    for (let round = 0; round < 7; round++) {
      for (const sample of round % 2 ? [...samples].reverse() : samples) measure(sample, loops);
    }
    const column = (read) => samples.map(read).join(" -> ");
    console.log([scenario, column((sample) => median(sample.times).toFixed(2)),
      column((sample) => Math.round(median(sample.allocations))),
      column((sample) => sample.frames.length), column((sample) => sample.bytes)].join(" | "));
  }
}

if (require.main === module) {
  const now = Date.now;
  try {
    Date.now = () => 1_750_000_000_000;
    benchmark();
  } finally {
    Date.now = now;
  }
}
