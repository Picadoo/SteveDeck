const test = require("node:test");
const assert = require("node:assert/strict");
const {
  SCRIPT_DO_TYPES,
  validateBotScript,
  validateConditionSyntax,
  optimizeRecordedSteps,
} = require("@mcbot/protocol");

test("validateBotScript：合法脚本通过检查，禁用步骤允许未知动作但降级为 warning", () => {
  const valid = validateBotScript(
    {
      name: "挂机巡检",
      loop: true,
      loopDelay: 5,
      trigger: { type: "interval", value: 60 },
      steps: [
        { do: "goto_location", name: "主城" },
        { do: "wait", s: 2 },
        // biome-ignore lint/suspicious/noThenProperty: then 是脚本 DSL 的条件分支字段名
        { do: "if", cond: "health<10 && (gui_open || !dead)", then: [{ do: "return_home" }] },
      ],
    },
    { knownLocations: ["主城", "家"], knownScripts: ["子脚本"] },
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.unknownDos.length, 0);
  assert.equal(valid.issues.length, 0);
  assert.equal(valid.stepCount, 4);

  const withDisabledBad = validateBotScript({
    name: "含禁用未知步骤",
    steps: [
      { do: "chat", msg: "ok" },
      { do: "not_exist_do", disabled: true },
    ],
  });
  assert.equal(withDisabledBad.ok, true);
  assert.equal(withDisabledBad.unknownDos.length, 0);
  assert.ok(withDisabledBad.issues.some((i) => i.code === "unknown_do_disabled" && i.severity === "warning"));
});

test("validateBotScript：未知启用动作、原型键、缺参、高危标记与跨引用告警", () => {
  const unknown = validateBotScript({
    name: "非法动作",
    steps: [{ do: "teleport_to_moon" }],
  });
  assert.equal(unknown.ok, false);
  assert.deepEqual(unknown.unknownDos, ["teleport_to_moon"]);

  const protoRaw = JSON.parse('{"name":"bad","__proto__":{"polluted":true},"steps":[]}');
  const protoRes = validateBotScript(protoRaw);
  assert.equal(protoRes.ok, false);
  assert.ok(protoRes.issues.some((i) => i.code === "forbidden_key"));

  const missingParams = validateBotScript(
    {
      name: "缺参检查",
      trigger: { type: "schedule", value: "25:99" },
      loop: true,
      steps: [
        { do: "goto" },
        { do: "goto_location", name: "未知地点" },
        { do: "dig", block: "" },
        { do: "place", item: "stone", x: "bad" },
        { do: "mod_click" },
        // biome-ignore lint/suspicious/noThenProperty: then 是脚本 DSL 的条件分支字段名
        { do: "if", cond: "", then: [] },
        { do: "run_script", name: "不存在的子脚本" },
        { do: "drop_all", keep: "sword" },
        { do: "attack", entity: "zombie" },
      ],
    },
    { knownLocations: ["家"], knownScripts: ["主线"] },
  );
  assert.equal(missingParams.ok, false);
  const codes = new Set(missingParams.issues.map((i) => i.code));
  for (const code of [
    "invalid_schedule",
    "invalid_goto",
    "unknown_location",
    "missing_block",
    "invalid_place",
    "missing_mod_target",
    "missing_cond",
    "unknown_subscript",
    "risky_action",
  ]) {
    assert.ok(codes.has(code), `缺少告警码: ${code}`);
  }
  assert.equal(missingParams.riskySteps.length, 2);

  const badTrig = validateBotScript({
    name: "坏触发器",
    trigger: { type: "bogus_trigger" },
    steps: [{ do: "wait", s: 1 }],
  });
  assert.equal(badTrig.ok, false);
  assert.ok(badTrig.issues.some((i) => i.code === "unknown_trigger"));

  const tightLoop = validateBotScript({
    name: "空转循环",
    loop: true,
    steps: [{ do: "chat", msg: "spam" }],
  });
  assert.equal(tightLoop.ok, true);
  assert.ok(tightLoop.issues.some((i) => i.code === "tight_loop"));

  const badInterval = validateBotScript({
    name: "负间隔",
    trigger: { type: "interval", value: 0 },
    steps: [{ do: "log", msg: "x" }],
  });
  assert.ok(badInterval.issues.some((i) => i.code === "invalid_interval"));
});

test("validateConditionSyntax：复合布尔表达式、变量插值与错误语法识别", () => {
  assert.equal(validateConditionSyntax("health<10 && (gui_open || !dead)"), null);
  assert.equal(validateConditionSyntax("var count >= 3 && inventory_count log < 32"), null);
  assert.equal(validateConditionSyntax("health<{min_hp}"), null);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试变量占位字面量
  assert.equal(validateConditionSyntax("var state == ${expected}"), null);

  assert.ok(validateConditionSyntax("health<10 &&") !== null);
  assert.ok(validateConditionSyntax("(health<10") !== null);
  assert.ok(validateConditionSyntax("health==10") !== null);
  assert.ok(validateConditionSyntax("bogus_cond > 1") !== null);
});

test("optimizeRecordedSteps：合并连续 wait、去首尾 wait、去重 equip、转 wait_gui_item", () => {
  const input = [
    { do: "wait", s: 1 },
    { do: "equip", item: "自助菜单" },
    { do: "equip", item: "自助菜单" },
    { do: "use_item" },
    { do: "wait", s: 1 },
    { do: "wait", s: 2 },
    { do: "find_and_click_slot", item: "签到", button: 0, matchLore: true },
    { do: "wait", s: 1 },
    { do: "find_and_click_slot", item: "领取", button: 0, matchLore: false },
    { do: "wait", s: 2 },
  ];

  const { steps, stats } = optimizeRecordedSteps(input);
  assert.equal(stats.droppedEdgeWaits, 2);
  assert.equal(stats.collapsedEquips, 1);
  assert.equal(stats.mergedWaits, 1);
  assert.equal(stats.insertedGuiWaits, 2);

  assert.deepEqual(
    steps.map((s) => s.do),
    [
      "equip",
      "use_item",
      "wait_gui_item",
      "find_and_click_slot",
      "wait_gui_item",
      "find_and_click_slot",
    ],
  );
  assert.equal(steps[2].item, "签到");
  assert.equal(steps[2].matchLore, true);
  assert.equal(steps[2].timeout, 8);
  assert.equal(steps[4].item, "领取");
  assert.ok(SCRIPT_DO_TYPES.includes("wait_gui_item"));
});
