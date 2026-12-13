const assert = require("node:assert/strict");
const { constants, performance, PerformanceObserver } = require("node:perf_hooks");
const { setImmediate: nextTurn } = require("node:timers/promises");
const api = require("../dist/viewer/entitySync");
const entityNames = require("../dist/utils/entityName");

const seed = 137;

function scene() {
  let random = seed;
  const coordinate = () => {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    return random / 4294967296 * 70 - 35;
  };
  const self = { id: 0, position: { x: 0, y: 64, z: 0 } };
  const entities = Array.from({ length: 864 }, (_, index) => ({
    id: index + 1,
    position: { x: index >= 352 ? 120 : coordinate(), y: index >= 288 ? 66 : 64, z: coordinate() },
    name: index < 96 ? "player" : index < 288 ? "zombie" : index < 320 ? "armor_stand" : index < 352 ? "text_display" : "cow",
    uuid: `id-${index}`,
    username: index < 96 ? `user${index}` : "",
    metadata: index < 96 || index >= 352 ? {} : { [index < 320 ? 2 : 23]: JSON.stringify({ text: `Name${index}` }) },
  }));
  const state = api.createEntitySyncState();
  const hasSkin = () => true;
  const sync = frame => api.syncViewerEntities(state, entities, self, 3600, hasSkin, frame);
  assert.equal(sync(0).added.length, 288);
  return { state, self, entities, sync };
}

function countStableWork() {
  const { state, sync } = scene();
  const counts = {};
  function count(target, method, label = method) {
    const original = target[method];
    counts[label] = 0;
    target[method] = function (...args) {
      counts[label]++;
      return original.apply(this, args);
    };
  }
  for (const method of ["extractCustomEntityName", "stripMcCodes", "isArmorStand"]) {
    count(entityNames, method);
  }
  for (const cache of ["uuidNameCache", "uuidSkinNameCache"]) {
    for (const method of ["set", "delete"]) count(state[cache], method, `${cache}.${method}`);
  }
  count(state.knownEntities, Symbol.iterator, "entriesIterations");
  for (let frame = 1; frame <= 100; frame++) {
    const { added, moved, removed } = sync(frame);
    assert.equal(added.length + moved.length + removed.length, 0);
  }
  console.log(JSON.stringify({ frames: 100, counts }));
}

function measure(mode) {
  const sessions = Array.from({ length: 4 }, scene);
  const frames = 100;
  const samples = [];
  let checksum = 0;
  for (let round = 0; round <= 5; round++) {
    const start = performance.now();
    for (let frame = 1; frame <= frames; frame++) {
      for (const { self, entities, sync } of sessions) {
        if (mode === "moving") {
          for (let index = 0; index < 288; index += 3) entities[index].position.x += frame % 4 < 2 ? 0.21 : -0.21;
          entities[322].metadata[23] = `Status ${frame}`;
          entities[130].metadata[2] = `HP ${frame}`;
        }
        if (mode === "teleport") self.position.x = frame % 10 === 1 ? -200 : 0;
        const { added, moved, removed } = sync(frame);
        checksum += added.length * 11 + moved.length * 5 + removed.length;
      }
    }
    if (round) samples.push((performance.now() - start) / (frames * sessions.length));
  }
  samples.sort((left, right) => left - right);
  for (const { self, state, sync } of sessions) {
    self.position.x = -200;
    assert.equal(sync(0).removed.length, 288);
    assert.equal(state.knownEntities.size, 0);
    assert.equal(state.holograms.stands.length, 0);
    assert.equal(state.holograms.cells.length, 0);
  }
  console.log(JSON.stringify({ mode, medianMsPerSessionFrame: +samples[2].toFixed(4), checksum }));
}

async function measureCollections() {
  assert.ok(global.gc, "Run node --expose-gc --max-semi-space-size=4 --random-seed=137 viewerEntityBench.cjs --gc");
  const sessions = Array.from({ length: 4 }, scene);
  const frames = 1200;
  const tick = frame => {
    for (const session of sessions) session.sync(frame);
  };
  for (let frame = 1; frame <= 100; frame++) tick(frame);
  global.gc();
  await nextTurn();
  await nextTurn();
  const startBytes = process.memoryUsage().heapUsed;
  let minorGC = 0;
  const observer = new PerformanceObserver(list => {
    for (const event of list.getEntries()) {
      if (event.detail.kind === constants.NODE_PERFORMANCE_GC_MINOR) minorGC++;
    }
  });
  observer.observe({ entryTypes: ["gc"] });
  for (let frame = 1; frame <= frames; frame++) tick(frame);
  await nextTurn();
  await nextTurn();
  observer.disconnect();
  global.gc();
  const activeBytes = process.memoryUsage().heapUsed;
  for (const session of sessions) session.entities.length = 0;
  tick(0);
  global.gc();
  const emptyBytes = process.memoryUsage().heapUsed;
  console.log(JSON.stringify({ sessions: sessions.length, frames, minorGC, startBytes, activeBytes, emptyBytes }));
}

function measureLongNames() {
  assert.ok(global.gc, "Run node --expose-gc --random-seed=137 viewerEntityBench.cjs --long-names");
  const self = { id: 1, position: { x: 0, y: 64, z: 0 } };
  const state = api.createEntitySyncState();
  function burst(count, length) {
    const entities = Array.from({ length: count }, (_, index) => ({
      id: index + 2, name: "zombie", uuid: `id${index}`, position: { x: 1, y: 64, z: 1 },
      metadata: { 2: `mob${index}:${"x".repeat(length)}` },
    }));
    api.syncViewerEntities(state, entities, self, 3600, () => false);
    api.syncViewerEntities(state, [], self, 3600, () => false);
  }
  function usedBytes() {
    global.gc();
    global.gc();
    return process.memoryUsage().heapUsed;
  }
  burst(128, 64);
  const baseBytes = usedBytes();
  burst(512, 32768);
  const departedBytes = usedBytes();
  assert.equal(state.knownEntities.size, 0);
  assert.equal(state.uuidNameCache.size, 512);
  assert.equal(state.uuidNameCache.get("id1").length, 32);
  state.uuidNameCache.clear();
  const clearedBytes = usedBytes();
  console.log(JSON.stringify({ baseBytes, departedBytes, clearedBytes, deltaBytes: departedBytes - clearedBytes }));
}

console.log(JSON.stringify({ node: process.version, seed }));
if (process.argv.includes("--counts")) countStableWork();
else if (process.argv.includes("--gc")) measureCollections();
else if (process.argv.includes("--long-names")) measureLongNames();
else for (const mode of ["stable", "moving", "teleport"]) measure(mode);
