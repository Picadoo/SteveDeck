const test = require("node:test");
const assert = require("node:assert/strict");

const { MAX_SESSIONS_PER_BOT, SessionLogTracker } = require("../dist/utils/sessionLog");

test("SessionLogTracker：上线/下线记录与时长计算（最新在前）", () => {
  let now = 1_700_000_000_000;
  const tracker = new SessionLogTracker({ now: () => now });

  const s1 = tracker.recordOnline("b1", now, "mc.example.com");
  assert.equal(s1.onlineAt, now);
  assert.equal(s1.offlineAt, null);
  assert.equal(tracker.getCurrentOnlineAt("b1"), now);

  // 进行中实时计算已持续秒数
  now += 95_000;
  let list = tracker.getSessions("b1", now);
  assert.equal(list.length, 1);
  assert.equal(list[0].durationSec, 95);

  // 下线闭合
  assert.equal(tracker.recordOffline("b1", now, "kick", "服务器重启"), true);
  assert.equal(tracker.getCurrentOnlineAt("b1"), null);

  // 重复下线幂等返回 false，不改写既有记录
  assert.equal(tracker.recordOffline("b1", now + 5000, "disconnect", "dup"), false);

  // 第二次上线排在第一条（最新在前）
  now += 300_000;
  tracker.recordOnline("b1", now, "mc.example.com");
  now += 45_000;
  list = tracker.getSessions("b1", now);
  assert.equal(list.length, 2);
  assert.equal(list[0].offlineAt, null);
  assert.equal(list[0].durationSec, 45);
  assert.equal(list[1].reason, "kick");
  assert.equal(list[1].detail, "服务器重启");
  assert.equal(list[1].durationSec, 95);
});

test("SessionLogTracker：磁盘恢复异常未闭合会话、优雅全关与清空历史保留在线段", () => {
  const start = 1_700_000_000_000;
  const tracker = new SessionLogTracker({
    now: () => start + 240_000,
    initial: {
      updatedAt: start + 120_000,
      bots: {
        b1: [
          {
            id: "old-open",
            onlineAt: start,
            offlineAt: null,
            durationSec: null,
            reason: null,
            detail: null,
            host: "mc.example.com",
          },
        ],
      },
    },
  });

  // 启动恢复时自动将上次未闭合记录按 updatedAt 收口为 restart
  assert.equal(tracker.isDirty(), true);
  let sessions = tracker.getSessions("b1");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].offlineAt, start + 120_000);
  assert.equal(sessions[0].durationSec, 120);
  assert.equal(sessions[0].reason, "restart");
  assert.equal(sessions[0].detail, "引擎异常中断");

  // 新开一段在线后，clearHistory 只清已结束记录、保留当前在线会话
  tracker.recordOnline("b1", start + 240_000);
  assert.equal(tracker.clearHistory("b1"), true);
  sessions = tracker.getSessions("b1", start + 300_000);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].offlineAt, null);
  assert.equal(sessions[0].durationSec, 60);

  // closeAllOpen 收口所有仍在线的会话
  assert.equal(tracker.closeAllOpen(start + 300_000, "restart", "引擎重启/关闭"), 1);
  sessions = tracker.getSessions("b1");
  assert.equal(sessions[0].offlineAt, start + 300_000);
  assert.equal(sessions[0].reason, "restart");
});

test("SessionLogTracker：单账号历史上限裁剪为 MAX_SESSIONS_PER_BOT", () => {
  let now = 1_700_000_000_000;
  const tracker = new SessionLogTracker({ now: () => now });
  for (let i = 0; i < MAX_SESSIONS_PER_BOT + 15; i++) {
    tracker.recordOnline("b1", now);
    now += 10_000;
    tracker.recordOffline("b1", now, "disconnect");
    now += 5_000;
  }
  const sessions = tracker.getSessions("b1");
  assert.equal(sessions.length, MAX_SESSIONS_PER_BOT);
  assert.equal(tracker.removeBot("b1"), true);
  assert.equal(tracker.getSessions("b1").length, 0);
});
