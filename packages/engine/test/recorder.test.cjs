const test = require("node:test");
const assert = require("node:assert/strict");
const { Recorder } = require("../src/modules/recorder.js");

function makeRecorder(botOverrides = {}) {
  const bot = {
    inventory: {
      slots: {
        36: { name: "clock", displayName: "Clock", nbt: { value: { display: { value: { Name: { value: "§b§l自助菜单" } } } } } },
      },
    },
    currentWindow: {
      slots: {
        13: { name: "paper", displayName: "§a每日签到" },
      },
    },
    ...botOverrides,
  };
  return new Recorder({ bot });
}

test("Recorder：基础聊天/命令/移动与原版GUI窗口录制并清除颜色码", () => {
  const rec = makeRecorder();
  rec.start();
  rec.note("chat", { message: "/menu" });
  rec.note("chat", { message: "你好" });
  rec.note("goto", { x: 10.6, y: 64.1, z: -20.4 });
  rec.note("use", { slot: 36 });
  rec.note("window_click", { slot: 13, button: 0 });
  rec.note("window_click", { slot: 14, button: 1 });
  rec.note("window_close", {});
  const out = rec.stop();

  assert.equal(out.count, 8);
  assert.deepEqual(out.steps, [
    { do: "cmd", cmd: "/menu" },
    { do: "chat", msg: "你好" },
    { do: "goto", x: 11, y: 64, z: -20 },
    { do: "equip", item: "自助菜单" },
    { do: "use_item" },
    { do: "find_and_click_slot", item: "每日签到", button: 0, matchLore: false },
    { do: "click_slot", slot: 14, button: 1 },
    { do: "close_gui" },
  ]);
});

test("Recorder：新增 NPC 交互与龙核心/VexView 模组菜单步骤录制", () => {
  const rec = makeRecorder();
  rec.start();
  rec.note("interact", { target: "§e传送管理员" });
  rec.note("mod_key", { provider: "vexview", key: "g" });
  rec.note("mod_click", { label: "§a领取礼包" });
  rec.note("mod_click", { slotKey: "slot_0", mouse: 1 });
  rec.note("dragoncore_key", { key: "t" });
  const out = rec.stop();

  assert.deepEqual(out.steps, [
    { do: "interact", target: "传送管理员" },
    { do: "mod_key", key: "G", provider: "vexview" },
    { do: "mod_click", label: "领取礼包" },
    { do: "mod_click", slotKey: "slot_0", mouse: 1 },
    { do: "dragoncore_key", key: "T" },
  ]);
});

test("Recorder：超过 1 秒停顿自动插入 wait；未开始录制不记录", () => {
  const rec = makeRecorder();
  rec.note("chat", { message: "ignored" });
  assert.equal(rec.status().count, 0);

  rec.start();
  rec.note("chat", { message: "step1" });
  rec.lastAt = Date.now() - 2500;
  rec.note("chat", { message: "step2" });
  const out = rec.stop();

  assert.equal(out.steps[0].do, "chat");
  assert.equal(out.steps[1].do, "wait");
  assert.ok(out.steps[1].s >= 2);
  assert.equal(out.steps[2].do, "chat");
});
