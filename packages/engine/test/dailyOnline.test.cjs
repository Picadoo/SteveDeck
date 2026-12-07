const test = require("node:test");
const assert = require("node:assert/strict");

const {
  utc8DayKey,
  utc8DayStartMs,
  DailyOnlineTracker,
} = require("../dist/utils/dailyOnline");

test("utc8DayKey 与 utc8DayStartMs 在东八区 00:00 边界正确翻日", () => {
  const beforeMidnight = Date.UTC(2026, 11, 6, 15, 59, 59); // 2026-12-06 23:59:59+08:00
  const atMidnight = Date.UTC(2026, 11, 6, 16, 0, 0); // 2026-12-07 00:00:00+08:00

  assert.equal(utc8DayKey(beforeMidnight), "2026-12-06");
  assert.equal(utc8DayKey(atMidnight), "2026-12-07");

  assert.equal(utc8DayStartMs(beforeMidnight), Date.UTC(2026, 11, 5, 16, 0, 0));
  assert.equal(utc8DayStartMs(atMidnight), atMidnight);
  assert.equal(utc8DayStartMs(atMidnight + 12345), atMidnight);
});

test("DailyOnlineTracker：同日多次断线重连累计不丢", () => {
  let now = Date.UTC(2026, 11, 7, 1, 0, 0); // 2026-12-07 09:00:00+08:00
  const tracker = new DailyOnlineTracker({ now: () => now });

  // 第一段在线：10 分钟（600s）
  tracker.syncOne("b1", true, now);
  now += 600_000;
  tracker.syncOne("b1", false, now);
  assert.equal(tracker.getTodaySec("b1", false, now), 600);

  // 离线 5 分钟不累计
  now += 300_000;
  assert.equal(tracker.getTodaySec("b1", false, now), 600);

  // 第二段在线：再挂 15 分 30 秒（930s），不刷新也能实时拿到含在途时长
  tracker.syncOne("b1", true, now);
  now += 930_000;
  assert.equal(tracker.getTodaySec("b1", true, now), 1530);

  // advanceAll 提交后断开再看依然是 1530s
  tracker.advanceAll([], now);
  assert.equal(tracker.getTodaySec("b1", false, now), 1530);
});

test("DailyOnlineTracker：跨东八区 00:00 持续挂机仅计新日 00:00 之后部分，离线角色清零", () => {
  let now = Date.UTC(2026, 11, 6, 15, 59, 0); // 2026-12-06 23:59:00+08:00
  const tracker = new DailyOnlineTracker({ now: () => now });

  // b1 持续在线，b2 在 23:59:30 下线
  tracker.syncOne("b1", true, now);
  tracker.syncOne("b2", true, now);
  now += 30_000; // 23:59:30+08:00
  tracker.syncOne("b2", false, now);
  assert.equal(tracker.getTodaySec("b1", true, now), 30);
  assert.equal(tracker.getTodaySec("b2", false, now), 30);

  // 推进到次日 00:02:00+08:00（过了 150s，其中仅 120s 在新日）
  now += 150_000;
  assert.equal(tracker.getTodaySec("b1", true, now), 120);
  assert.equal(tracker.getTodaySec("b2", false, now), 0);

  // syncOne / advanceAll 翻日后同样只保留新日 120s
  tracker.advanceAll(["b1"], now);
  assert.equal(tracker.getTodaySec("b1", true, now), 120);
  assert.equal(tracker.getTodaySec("b2", false, now), 0);
});

test("DailyOnlineTracker：磁盘快照恢复（同日继承 / 隔日归零）与 remove", () => {
  let now = Date.UTC(2026, 11, 7, 2, 0, 0); // 2026-12-07 10:00:00+08:00
  const t1 = new DailyOnlineTracker({ now: () => now });
  t1.syncOne("b1", true, now);
  t1.syncOne("b2", true, now);
  now += 1800_000; // +30m
  t1.syncOne("b1", false, now);
  t1.advanceAll(["b2"], now);

  const disk = t1.snapshotForDisk(now);
  assert.equal(disk.day, "2026-12-07");
  assert.equal(disk.bots.b1, 1800);
  assert.equal(disk.bots.b2, 1800);

  // 同日重启恢复
  const tSameDay = new DailyOnlineTracker({ now: () => now + 60_000, initial: disk });
  assert.equal(tSameDay.getTodaySec("b1", false, now + 60_000), 1800);
  assert.equal(tSameDay.getTodaySec("b2", false, now + 60_000), 1800);

  // remove 清理
  tSameDay.remove("b1");
  assert.equal(tSameDay.getTodaySec("b1", false, now + 60_000), 0);
  assert.equal(tSameDay.snapshotForDisk(now + 60_000).bots.b1, undefined);

  // 隔日重启归零
  const nextDay = Date.UTC(2026, 11, 7, 16, 10, 0); // 2026-12-08 00:10:00+08:00
  const tNextDay = new DailyOnlineTracker({ now: () => nextDay, initial: disk });
  assert.equal(tNextDay.getTodaySec("b1", false, nextDay), 0);
  assert.equal(tNextDay.getTodaySec("b2", false, nextDay), 0);
});
