const assert = require("node:assert/strict");
const test = require("node:test");
const { setup, rule, makePack, messages, countScans, seed } = require("./monitorBench.cjs");
const { monitorText, stripColor, parseNum, UNITS } = require("../src/utils/monitorParse");

function monitor(context, options) {
  const fixture = setup(options);
  context.after(fixture.close);
  return fixture;
}

function clock(context) {
  const original = Date.now;
  const time = { now: 1700000000000 };
  Date.now = () => time.now;
  context.after(() => { Date.now = original; });
  return time;
}

test("数值快路径与原有首个数字提取一致，保留负零、单位、逗号和混杂文本", () => {
  const values = ["", null, undefined, -2, "-0", "0x10", "-.5", "01e4", "1,,2", "9".repeat(400)];
  for (const [, amount] of messages(100, 1).map((line) => line.split("="))) {
    for (const suffix of ["", ".10", " 千", "万亿", ",123", "e5", "\n", "京", " 兆 "]) {
      values.push(`-${amount}${suffix}`, ` §a+${amount}${suffix} 7亿`);
    }
  }
  for (const input of values) {
    const match = String(input ?? "").replace(/,/g, "").trim().match(/(-?\d+(?:\.\d+)?)\s*(万亿|京|千|万|亿|兆)?/);
    const expected = match ? parseFloat(match[1]) * (UNITS[match[2]] ?? 1) : null;
    assert.equal(parseNum(input), expected, String(input));
  }
});

test("前 30 名与稳定全排一致，保留整数键、同分顺序、负数和 500 键上限", (context) => {
  const manual = [{ ...rule, pattern: "([^= ]+)=(-?\\d+)" }];
  const fixture = monitor(context, { manual });
  const names = ["__proto__", "toString", "constructor", "40", "2", "00", "7"];
  const expected = Object.create(null);
  let total = 0;
  let state = seed;
  function add(key, value) {
    fixture.send(`${key}=${value}`);
    total += value;
    if (!Object.hasOwn(expected, key) && Object.keys(expected).length === 500) return;
    const entry = expected[key] ??= { count: 0, total: 0, last: null, max: null };
    entry.count++;
    entry.total += value;
    entry.last = value;
    entry.max = Math.max(entry.max ?? value, value);
  }
  function check() {
    const actual = fixture.read().ore;
    const best = Object.entries(expected).sort((left, right) =>
      right[1].total - left[1].total || right[1].count - left[1].count).slice(0, 30);
    assert.deepEqual(Object.entries(actual.byKey), Object.entries(Object.fromEntries(best)));
    assert.equal(Object.getPrototypeOf(actual.byKey), Object.prototype);
    assert.equal(actual.total, total);
  }
  for (let index = 0; index < 501; index++) {
    add(names[index] ?? `item${index}`, index < 40 ? 0 : index % 13 - 6);
    if ([28, 29, 30, 39, 498, 499, 500].includes(index)) check();
  }
  for (let index = 0; index < 1200; index++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    add(`item${state % 530}`, state % 17 - 8);
    if (index % 37 === 0) check();
  }
  add("__proto__", 1000);
  check();
  assert.equal(Object.keys(fixture.instance._monitorStats.ore.byKey).length, 500);
  fixture.instance.resetMonitorStats();
  fixture.send("item500=2");
  assert.deepEqual(Object.keys(fixture.read().ore.byKey), ["item500"]);
});

test("近期窗口与顺序数组差分，覆盖回绕、部分过期、改价、暂停恢复和 v1 快照", (context) => {
  const time = clock(context);
  const start = time.now;
  const pack = makePack();
  pack.monitorRules[0].persist = true;
  pack.pricing.prices = { item0: 0, item5: 0.25 };
  pack.pricing.regexPrices = [{ pattern: "[135]$", price: 0.1 }, { pattern: "7$", price: 0 }];
  const fixture = monitor(context, { packs: [pack] });
  let history = [];
  function check(target = fixture) {
    history = history.filter((entry) => time.now - entry.at < 600000).slice(-2000);
    let items = 0;
    let value = 0;
    let priced = false;
    for (const { item, count } of history) {
      const price = pack.pricing.prices[item] ??
        (/[135]$/.test(item) ? pack.pricing.regexPrices[0].price : /7$/.test(item) ? 0 : null);
      items += count;
      if (price != null) {
        priced = true;
        value += price * count;
      }
    }
    const minutes = Math.max(1 / 60, Math.min(10, (time.now - start) / 60000));
    const result = target.read().ore.packBuckets;
    assert.equal(result.recentItems, items);
    assert.equal(result.recentPerMin, items / minutes);
    assert.equal(result.recentValuePerHour, priced ? (value / minutes) * 60 : undefined);
  }
  for (const [index, line] of messages(311, 20).entries()) {
    time.now = start + index * 500;
    fixture.send(line);
    for (const [, item, count] of line.matchAll(/(item\d+)=(\d+)/g)) {
      history.push({ at: time.now, count: Number(count), item });
    }
    if (index % 17 === 0 || [98, 99, 100, 199, 200].includes(index)) check();
  }
  check();
  const recent = fixture.instance._rulePackBucketStates.ore.recent;
  assert.equal(recent.length, 2000);
  assert.equal(recent.entries.length, 2000);
  assert.ok(recent.units.length <= 2000);
  time.now = history[0].at + 599999;
  check();
  time.now++;
  check();
  pack.pricing.regexPrices[0].price = 0.3;
  fixture.instance.reloadRulePacks();
  check();
  fixture.active = [];
  assert.deepEqual(fixture.instance.reloadRulePacks().stats, {});
  fixture.active = [pack];
  fixture.instance.reloadRulePacks();
  check();
  fixture.close();
  assert.equal(fixture.saved.version, 1);
  assert.deepEqual(fixture.saved.bucketStates.ore.recent, history);
  const restored = monitor(context, { packs: [pack], saved: fixture.saved });
  check(restored);
  time.now = history.at(-1).at + 600000;
  check(restored);
  restored.send("loot item7=2");
  assert.equal(restored.read().ore.packBuckets.recentValuePerHour, 0);
  restored.instance.resetMonitorStats();
  assert.equal(restored.read().ore.packBuckets.recentValuePerHour, undefined);
  assert.deepEqual(restored.saved.bucketStates, {});
});

test("相同配置不重复校验，原地改写、用户名替换和价格原文各自生效", (context) => {
  const pack = makePack();
  const pattern = "^{username}$";
  pack.classify[0].buckets[0].when = { itemRegex: pattern };
  pack.pricing.regexPrices = [{ pattern, price: 9 }];
  const manual = [{ ...rule, pattern: "([^= ]+)=(\\d+)" }];
  const fixture = monitor(context, { packs: [pack], manual });
  const { instance, send, read } = fixture;
  const initial = fixture.validations;
  for (let index = 0; index < 20; index++) instance.reloadRulePacks();
  assert.equal(fixture.validations, initial);
  send("demo=1 {username}=2");
  assert.equal(read().ore.packBuckets.buckets[0].total, 1);
  assert.equal(read().ore.packBuckets.totalValue, 18);
  instance.config.username = "a.b";
  instance.reloadRulePacks();
  send("demo=2 a.b=3 axb=4");
  assert.equal(read().ore.packBuckets.buckets[0].total, 4);
  manual[0].pattern = "(a+)+$";
  instance.reloadRulePacks();
  send("a.b=7");
  assert.equal(read().ore.total, 12);
  manual[0].pattern = "(item\\d+)=(\\d+)";
  instance.reloadRulePacks();
  send("item2=8");
  assert.equal(read().ore.total, 20);
  instance.saveConfig = () => false;
  assert.throws(() => instance.setMonitorRules([]), /保存失败/);
  send("item2=3");
  assert.equal(read().ore.total, 23);
});

test("同一消息的行条件只判断一次，每次命中仍单独读取钓鱼状态", (context) => {
  const time = clock(context);
  const pack = makePack();
  pack.classify[0].buckets[0].when.recentBiteSec = 1;
  const fixture = monitor(context, { packs: [pack] });
  let reads = 0;
  fixture.instance.getFishingStats = () => ({
    lastReelEvidence: { bite: true, at: time.now - (reads++ % 2 ? 1001 : 1000) },
  });
  const scans = countScans(() => {
    fixture.send("loot item1=2 item2=3 item3=4");
    fixture.send("skip item1=5 item2=6");
    fixture.send("loot item1=7 item2=8");
  });
  assert.equal(reads, 5);
  assert.equal(scans.line, 3);
  const stats = fixture.read().ore.packBuckets;
  assert.deepEqual(stats.buckets.map((bucket) => bucket.total), [14, 21]);
  assert.equal(stats.recentItems, 14);
  assert.equal(stats.totalValue, 70);
});

test("去色后按 UTF-16 截断，适配器收到原消息，零宽守卫、全局匹配和清理不变", (context) => {
  for (const text of [`${"§a".repeat(1024)}item1=7`, "§\n§r", `${"x".repeat(999)}😀`, "\udc00".repeat(1200)]) {
    assert.equal(monitorText(text), stripColor(text).slice(0, 1000));
  }
  let seen;
  let closed = 0;
  const extension = {
    onMessage(original, text) { seen = { original, text }; },
    close() { closed++; },
  };
  const manual = [rule, { ...rule, id: "copy" }, { ...rule, id: "zero", pattern: "(?=.)" }];
  const fixture = monitor(context, { manual, extension });
  const original = { toString: () => `§aloot item1=2 item1=3${"x".repeat(1000)} item2=9` };
  fixture.send(original);
  assert.equal(seen.original, original);
  assert.equal(seen.text, stripColor(original.toString()).slice(0, 1000));
  assert.equal(fixture.read().zero.count, 501);
  assert.equal(fixture.read().ore.total, 5);
  assert.equal(fixture.read().copy.total, 5);
  fixture.instance.reloadRulePacks();
  fixture.send({ toString() { throw new Error("invalid"); } });
  fixture.send("item1=2");
  assert.equal(fixture.read().zero.count, 508);
  fixture.close();
  fixture.close();
  assert.equal(fixture.instance.bot.listenerCount("message"), 0);
  assert.equal(closed, 1);
});
