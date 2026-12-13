const { EventEmitter } = require("node:events");
const { performance } = require("node:perf_hooks");
const safePattern = require("../src/utils/safePattern");

const seed = 0x5eed;
const rule = {
  id: "ore", label: "ore", enabled: true, pattern: "(item\\d+)=(\\d+)",
  keyGroup: 1, valueGroup: 2, numberMode: true, agg: "sum",
};

function messages(size, width) {
  let state = seed;
  return Array.from({ length: size }, (_, index) => {
    const items = Array.from({ length: width }, (_, offset) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return `item${index * width + offset}=${1 + state % 99}`;
    });
    return `loot ${items.join(" ")}`;
  });
}

function makePack() {
  return {
    id: "demo", monitorRules: [{ ...rule }],
    classify: [{ ruleId: rule.id, buckets: [{ key: "main", label: "main", when: { lineRegex: "^loot" } }] }],
    pricing: {
      ruleId: rule.id,
      regexPrices: Array.from({ length: 16 }, (_, index) => ({ pattern: `^none${index}$`, price: 7 }))
        .concat({ pattern: "^item", price: 2 }),
    },
  };
}

function setup({ packs = [], manual = [], extension, saved } = {}) {
  const instance = {
    bot: Object.assign(new EventEmitter(), { username: "demo", entity: {} }),
    config: { id: "offline", username: "demo", settings: { monitorRules: manual } },
    io: { to() { return this; }, emit() {} },
    hasWatchers: () => false,
  };
  const fixture = {
    instance, packs, active: packs, saved, validations: 0,
    send: (text) => instance.bot.emit("message", text),
    read: () => instance.getMonitor().stats,
    close: () => instance.cleanupHooks[0](),
  };
  const store = {
    getAllRulePacks: () => fixture.packs,
    resolveRulePacksForBot: () => fixture.active,
    rulePackScanIncomplete: () => false,
    loadBotRulePackStats: () => structuredClone(fixture.saved),
    saveBotRulePackStats(_id, data) { fixture.saved = structuredClone(data); return true; },
  };
  const originals = new Map();
  function replace(name, exports) {
    const id = require.resolve(name);
    originals.set(id, require.cache[id]);
    if (exports) require.cache[id] = { id, filename: id, loaded: true, exports };
    else delete require.cache[id];
  }
  try {
    replace("../src/adapters/index.js", { getServerAdapter: () => ({ createMonitor: () => extension }) });
    replace("../src/rulePacks/store", store);
    replace("../src/rulePacks/schema");
    replace("../src/utils/safePattern", {
      ...safePattern,
      validatePattern(pattern) { fixture.validations++; return safePattern.validatePattern(pattern); },
    });
    replace("../src/rulePacks/runtime");
    replace("../src/modules/message_monitor");
    require("../src/modules/message_monitor")(instance);
  } finally {
    for (const [id, original] of originals) {
      if (original) require.cache[id] = original;
      else delete require.cache[id];
    }
  }
  return fixture;
}

function countScans(run) {
  const original = RegExp.prototype.exec;
  const counts = { line: 0, price: 0 };
  RegExp.prototype.exec = function (text) {
    if (this.source === "^loot") counts.line++;
    if (this.source === "^item" || this.source.startsWith("^none")) counts.price++;
    return original.call(this, text);
  };
  try { run(); } finally { RegExp.prototype.exec = original; }
  return counts;
}

function retainedHeap() {
  const fixture = setup({ manual: [{ ...rule, numberMode: false }] });
  function used() {
    global.gc();
    return process.memoryUsage().heapUsed;
  }
  try {
    const start = used();
    for (let index = 0; index < 160; index++) {
      fixture.send(`loot item${index}=${String(index).padStart(20, "0")} ${"x".repeat(131072)}`);
    }
    fixture.send("loot item0=1");
    console.log(`long-text retained_MiB=${((used() - start) / 1048576).toFixed(3)}`);
  } finally {
    fixture.close();
  }
}

function benchmark() {
  const lines = messages(100, 20);
  const singles = messages(5000, 1);
  const fast = process.argv.includes("--quick");
  const rounds = fast ? 1 : 7;
  const originalNow = Date.now;
  Date.now = () => 1700000000000;
  const packed = setup({ packs: [makePack()] });
  const manual = setup({ manual: [rule] });
  const reload = setup({ packs: [makePack()] });
  function repeat(times, run) {
    for (let index = 0; index < times; index++) run(index);
  }
  function measure(name, times, run) {
    const samples = [];
    repeat(2, () => repeat(times, run));
    repeat(rounds, () => {
      global.gc?.();
      const start = performance.now();
      repeat(times, run);
      samples.push(performance.now() - start);
    });
    samples.sort((left, right) => left - right);
    console.log(`${name} n=${times} median_ms=${samples[Math.floor(rounds / 2)].toFixed(3)}`);
  }
  try {
    console.log({ node: process.version, intl: typeof Intl, seed, rounds });
    const initial = reload.validations;
    repeat(100, reload.instance.reloadRulePacks);
    const reload100Validations = reload.validations - initial;
    lines.forEach(packed.send);
    packed.read();
    singles.slice(0, 500).forEach(manual.send);
    measure("reload", 1000, reload.instance.reloadRulePacks);
    measure("single-hit", 5000, (index) => packed.send(singles[index]));
    measure("multi-hit", 1000, (index) => packed.send(lines[index % lines.length]));
    measure("top30-of-500", 500, manual.read);
    measure("packed-stable", 100, packed.read);
    measure("packed-changing", 100, (index) => { packed.send(singles[index]); packed.read(); });
    if (global.gc) retainedHeap();
    const scans = countScans(() => {
      lines.forEach(reload.send);
      repeat(10, reload.read);
    });
    console.log({ reload100Validations, ...scans });
  } finally {
    packed.close();
    manual.close();
    reload.close();
    Date.now = originalNow;
  }
}

module.exports = { rule, makePack, messages, setup, countScans, seed };
if (require.main === module) benchmark();
