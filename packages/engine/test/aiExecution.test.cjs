const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const protocol = require("@mcbot/protocol");

const src = path.resolve(__dirname, "../src");
const compiled = new Map();
const script = (name = "巡检") => ({ name, steps: [{ do: "wait", s: 1 }] });
const completion = (value) => Response.json({
  choices: [{ message: { content: typeof value === "string" ? value : JSON.stringify(value) } }],
});

function compile(name) {
  if (compiled.has(name)) return compiled.get(name);
  const source = fs.readFileSync(path.join(src, `${name}.ts`), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const factory = new Function("exports", "require", "fetch", outputText);
  compiled.set(name, factory);
  return factory;
}

function fixture() {
  const events = [];
  const requests = [];
  const lib = {};
  const routes = {};
  const socket = {};
  const position = { x: 1, y: 2, z: 3, offset() { return this; }, distanceTo() { return 2; } };
  const inst = {
    bot: {
      game: { dimension: "overworld" }, entity: { position }, health: 20, food: 20,
      inventory: { slots: [], items: () => [] }, entities: {}, players: {},
    },
    _worldEpoch: 1, _connEpoch: 1, _scripts: Object.create(null), _runningScript: null,
    preloadScripts(scripts) { this._scripts = { ...scripts }; events.push("preload"); },
    saveScript(value) {
      this._scripts[value.name] = value;
      events.push(`save ${value.name}`);
      return { success: true };
    },
    tryStartScript(name) {
      assert.ok(Object.hasOwn(this._scripts, name));
      assert.equal(this._runningScript, null);
      events.push(`start ${name}`);
      this._runningScript = { name };
      return { success: true };
    },
    startScript() { assert.fail("不能使用无返回值的旧启动接口"); },
    stopScript() {
      events.push(`stop ${this._runningScript.name}`);
      this._runningScript = null;
    },
  };
  const manager = {
    getInstance: () => inst,
    getConfig: () => ({ id: "bot", username: "tester", host: "local.invalid", loginPassword: "private-pass" }),
    getRecentChat: () => [], getRecentOps: () => [],
    loadScripts: () => lib, saveScripts: () => events.push("persist"),
    eachInstance: (callback) => callback(inst),
  };
  const env = {
    events, requests, inst, manager, lib, position,
    request: async () => completion(script()),
    wait: require("node:timers/promises").setTimeout,
  };
  let config = JSON.stringify({ baseUrl: "https://example.invalid/v1", model: "mock", apiKey: "fake-api-secret" });
  const injected = {
    fs: {
      readFileSync: () => config, writeFileSync: (_file, value) => { config = value; }, renameSync() {},
    },
    "../config/paths": { dataPath: () => "memory" },
    "../botManager": { botManager: manager },
    "../rulePacks/store": { resolveRulePacksForBot: () => env.packs || [] },
    "../utils/items": require("../src/utils/items"),
    "@mcbot/protocol": protocol,
    "node:timers/promises": { setTimeout: (...args) => env.wait(...args) },
  };
  const modules = {};
  function load(name) {
    if (modules[name]) return modules[name];
    assert.ok(["ai/generate", "ai/scripts", "ai/model", "ai/safety", "ai/observe", "utils/botStats",
      "api/ack", "api/scriptHandlers", "api/aiRoutes"].includes(name), name);
    const exports = modules[name] = {};
    const localRequire = (key) => injected[key] ?? load(path.posix.join(path.posix.dirname(name), key));
    const fetch = async (url, init) => {
      requests.push({ url, ...init, body: JSON.parse(init.body) });
      return env.request(init);
    };
    compile(name)(exports, localRequire, fetch);
    return exports;
  }
  Object.assign(env, load("ai/generate"), load("ai/observe"));
  env.shutdown = load("api/aiRoutes").registerAiRoutes({ post: (url, _guard, handler) => { routes[url] = handler; } }, []);
  load("api/scriptHandlers").registerScriptHandlers({ on: (key, handler) => { socket[key] = handler; } });
  env.command = (key, payload) => {
    let result;
    socket[`script:${key}`](payload, (ack) => { result = ack; });
    return result;
  };
  env.post = (key, body) => {
    const req = Object.assign(new EventEmitter(), { params: { id: "bot" }, body });
    const res = Object.assign(new EventEmitter(), {
      code: 200, messages: [], setHeader() {}, flushHeaders() { this.headersSent = true; },
      status(code) { this.code = code; return this; },
      json(data) { this.data = data; this.writableEnded = true; },
      write(line) { this.messages.push(JSON.parse(line.slice(6))); },
      end() { this.writableEnded = true; },
    });
    const done = Promise.resolve(routes[`/api/ai/${key}/:id`](req, res));
    return { req, res, done };
  };
  return env;
}

test("生成、Agent、HTTP 运行和 Socket 启动均拒绝错误脚本，未完成草稿仍可保存", async () => {
  const env = fixture();
  const bad = { name: " 草稿 ", steps: [{ do: "repeat", times: 2, steps: [{ do: "goto" }] }] };
  env.request = () => completion(bad);
  await assert.rejects(env.generateScript("bot", "走路"), /坐标/);
  await assert.rejects(env.runAgent("bot", "走路"), /坐标/);
  assert.equal(env.post("script", { script: bad }).res.code, 400);
  assert.deepEqual(env.events, []);
  const saved = env.command("save", { script: bad });
  assert.equal(saved.ok, true);
  assert.ok(saved.data.warnings.some((issue) => issue.code === "invalid_goto"));
  assert.equal(env.command("start", { id: "bot", name: "草稿" }).ok, false);
  assert.deepEqual(env.events, ["persist", "preload"]);
  const empty = { name: "空草稿", steps: [] };
  assert.equal(env.post("script", { script: empty, run: false }).res.data.started, false);
  assert.equal(env.command("start", { id: "bot", name: empty.name }).ok, false);
  const disabledDraft = { ...bad, trigger: { type: "damage" } };
  assert.equal(env.command("save", { script: disabledDraft }).ok, true);
  assert.equal(env.lib["草稿"].enabled, false);
});

test("导入的带空格脚本按原键查询、修改、运行和删除，不影响另一份脚本", () => {
  const env = fixture();
  const original = env.lib.A = script("A");
  const imported = env.lib[" A "] = script(" A ");
  assert.equal(env.command("detail", { name: " A " }).data, imported);
  assert.equal(env.command("save", { script: { ...imported, description: "updated" } }).ok, true);
  assert.equal(env.lib[" A "].description, "updated");
  assert.equal(env.command("start", { id: "bot", name: " A " }).ok, true);
  assert.equal(env.inst._runningScript.name, " A ");
  assert.equal(env.command("delete", { name: " A " }).ok, true);
  assert.equal(env.command("detail", { name: " A " }).data, null);
  env.command("delete", { name: " A " });
  assert.equal(env.lib.A, original);
  const longName = "B".repeat(120);
  env.lib[longName] = script(longName);
  assert.equal(env.command("delete", { name: longName }).ok, true);
  assert.deepEqual(Object.keys(env.lib), ["A"]);
});

test("嵌套步数、深度、非法键、无有效步骤的循环在写库和预载前拒绝", () => {
  const env = fixture();
  let deep = [{ do: "wait" }];
  for (let depth = 0; depth < 11; depth++) deep = [{ do: "repeat", steps: deep }];
  for (const bad of [
    script(" __proto__ "), script("constructor"), script("x".repeat(81)),
    JSON.parse('{"name":"bad","steps":[{"do":"wait","args":{"prototype":{}}}]}'),
    JSON.parse('{"steps":[{"do":"if","then":{}}]}'),
    { steps: [{ do: "repeat", disabled: true, steps: Array(2000).fill({ do: "wait" }) }] },
    { steps: deep }, { steps: [{ do: "wait", disabled: true }, { do: "note" }], loop: true },
  ]) {
    const value = { name: "bad", ...bad };
    assert.equal(env.command("save", { script: value }).ok, false);
    assert.equal(env.post("script", { script: value, run: false }).res.code, 400);
  }
  assert.deepEqual(env.events, []);
  assert.deepEqual(env.lib, {});
});

test("生成兼容包裹和代码栏，仅修正一次，禁用未知动作后复检", async () => {
  const env = fixture();
  const value = { name: " 巡检 ", trigger: { type: "bad" }, steps: [{ do: "bad" }, { do: "wait" }] };
  env.request = () => completion(`\`\`\`json\n${JSON.stringify({ script: value })}\n\`\`\``);
  const result = await env.generateScript("bot", "巡检");
  assert.equal(env.requests.length, 2);
  assert.equal(result.script.name, "巡检");
  assert.equal(result.script.steps[0].disabled, true);
  assert.equal(result.script.trigger.type, "manual");
  assert.ok(result.warnings.length > 0);
  assert.equal(protocol.validateBotScript(result.script).ok, true);
  assert.deepEqual(env.events, []);
  env.request = () => completion({ name: "bad", steps: [{ do: "bad" }] });
  await assert.rejects(env.generateScript("bot", "巡检"), /有效步骤/);
});

test("普通生成对其他 Schema 错误也只重试一次，保留合法字段，修正提示不含原始参数", async () => {
  const env = fixture();
  const invalid = { name: "修正", steps: [{ do: "goto", targetHint: "do-not-replay" }] };
  const fixed = {
    name: "修正", category: "预设", enabled: false, trigger: { type: "manual" },
    steps: [{ do: "cmd", text: "/home" }, { do: "cmd", cmd: "warp town" }],
  };
  env.request = () => completion(env.requests.length === 1 ? invalid : fixed);
  assert.deepEqual((await env.generateScript("bot", "回家")).script, fixed);
  assert.equal(env.requests.length, 2);
  assert.match(JSON.stringify(env.requests[1].body), /invalid_goto/);
  assert.doesNotMatch(JSON.stringify(env.requests[1].body), /do-not-replay/);
  env.request = () => completion(invalid);
  await assert.rejects(env.generateScript("bot", "回家"), /坐标/);
  assert.equal(env.requests.length, 4);
  assert.deepEqual(env.events, []);
});

test("HTTP 保存成功与真实启动结果独立，Socket 和 SSE 如实报告拒绝，绝不调用旧接口", async () => {
  const env = fixture();
  env.inst.tryStartScript = () => ({ success: false, error: "槽位繁忙" });
  assert.deepEqual(env.post("script", script()).res.data, { ok: true, saved: "巡检", started: false, error: "槽位繁忙" });
  assert.deepEqual(env.events, ["persist", "preload"]);
  assert.deepEqual(env.command("start", { id: "bot", name: "巡检" }), { ok: false, error: "槽位繁忙" });
  env.request = () => completion(script("临时"));
  const { done, res } = env.post("agent", { maxRounds: 1 });
  await done;
  assert.equal(res.messages.at(-1).type, "error");
  assert.match(res.messages.at(-1).message, /槽位繁忙/);
  assert.ok(!res.messages.some((item) => item.phase === "run" || item.phase === "done" || item.type === "result"));
  assert.equal(env.inst._scripts["临时"], undefined);
  delete env.inst.tryStartScript;
  assert.equal(env.post("script", script()).res.data.started, false);
  assert.equal(env.command("start", { id: "bot", name: "巡检" }).ok, false);
  await assert.rejects(env.runAgent("bot", "巡检"), /未就绪/);
});

test("启动成功维持 HTTP、Socket、SSE 的现有返回字段，正常 req.close 不取消响应", async () => {
  const env = fixture();
  assert.deepEqual(env.post("script", script("用户")).res.data, { ok: true, saved: "用户", started: true });
  env.inst._runningScript = null;
  assert.equal(env.command("start", { id: "bot", name: "用户" }).ok, true);
  env.inst._runningScript = null;
  const { done, req, res } = env.post("agent", { goal: "巡检", maxRounds: 1 });
  req.emit("close");
  await done;
  assert.equal(env.requests[0].signal.aborted, false);
  assert.equal(res.messages.at(-1).type, "result");
  assert.equal(res.messages.at(-1).rounds, 1);
  assert.equal(res.messages.at(-1).script.name, "巡检");
  assert.ok(res.messages.some((item) => item.phase === "run"));
  assert.equal(res.writableEnded, true);
  assert.equal(req.listenerCount("aborted") + res.listenerCount("close") + res.listenerCount("error"), 0);
});

test("同一机器人仅一个 Agent 能生成，取消后释放，其他机器人可独立执行", async () => {
  const env = fixture();
  const other = { ...env.inst, _scripts: {} };
  env.manager.getInstance = (id) => id === "other" ? other : env.inst;
  env.request = ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const { res, done } = env.post("agent", { goal: "等候" });
  await assert.rejects(env.runAgent("bot", "第二个"), /已有 Agent/);
  assert.equal(env.requests.length, 1);
  env.request = () => completion(script());
  assert.equal((await env.runAgent("other", "其他", { maxRounds: 1 })).rounds, 1);
  res.emit("close");
  await done;
  assert.equal(env.requests[0].signal.aborted, true);
  assert.ok(!res.messages.some((item) => item.type === "result" || item.type === "error"));
  assert.equal(env.inst._runningScript, null);
  assert.equal((await env.runAgent("bot", "重试", { maxRounds: 1 })).rounds, 1);
});

test("引擎关停取消全部在途模型请求，结束 SSE 并拒绝迟到的启动操作", async () => {
  const env = fixture();
  env.request = ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const stream = env.post("agent", {});
  const pending = env.post("generate", {});
  env.shutdown();
  env.shutdown();
  await Promise.all([stream.done, pending.done]);
  assert.equal(env.requests.length, 2);
  assert.ok(env.requests.every((request) => request.signal.aborted));
  assert.equal(stream.res.writableEnded, true);
  assert.equal(pending.res.code, 503);
  assert.equal(env.post("script", { script: script() }).res.code, 503);
  assert.deepEqual(env.events, []);
});

test("生成断开会取消正在进行的重试，客户端不收脚本或报错", async () => {
  const env = fixture();
  const retry = new EventEmitter();
  const pending = new Promise((resolve) => retry.once("ready", resolve));
  env.request = ({ signal }) => {
    if (env.requests.length === 1) return completion({ name: "bad", steps: [{ do: "missing" }, { do: "wait" }] });
    retry.emit("ready");
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const { req, res, done } = env.post("generate", {});
  await pending;
  req.emit("aborted");
  await done;
  assert.equal(env.requests[1].signal.aborted, true);
  assert.equal(res.data, undefined);
  assert.equal(req.listenerCount("aborted") + res.listenerCount("close"), 0);
});

test("收到响应头后连接关闭也会中断流读取，不等待完整响应", async () => {
  const env = fixture();
  const stream = new EventEmitter();
  const reading = new Promise((resolve) => stream.once("read", resolve));
  let cancelled = false;
  env.request = () => new Response(new ReadableStream({
    pull() { stream.emit("read"); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }));
  const { res, done } = env.post("generate", {});
  await reading;
  res.emit("close");
  await done;
  assert.equal(cancelled, true);
  assert.equal(res.data, undefined);
  assert.equal(env.requests.length, 1);
});

test("Agent 遇到已有脚本、用户接管、切世界、重连或保存失败时，不能启动或抢占", async () => {
  for (const setup of [
    (env) => { env.inst._runningScript = { name: "巡检" }; },
    (env) => { env.inst._customJs = { name: "手工" }; },
    (env) => { env.inst._manualControlActive = true; },
    (env) => { env.inst._scripts["巡检"] = script(); },
    (env) => { env.inst._worldEpoch++; },
    (env) => { env.inst._connEpoch++; },
    (env) => { env.inst.bot = { ...env.inst.bot }; },
    (env) => { env.manager.getInstance = () => ({ ...env.inst }); },
    (env) => { env.inst.saveScript = () => ({ success: false, error: "拒绝" }); },
  ]) {
    const env = fixture();
    env.request = () => { setup(env); return completion(script()); };
    await assert.rejects(env.runAgent("bot", "目标", { maxRounds: 1 }));
    assert.deepEqual(env.events, []);
  }
  const env = fixture();
  env.inst._runningScript = { name: "用户任务" };
  await assert.rejects(env.runAgent("bot", "巡检"), /其他任务/);
  assert.equal(env.requests.length, 0);
});

test("取消等待只停止自己的运行对象，同名接管和新世界均不受影响", async () => {
  for (const kind of ["owned", "replaced", "world"]) {
    const env = fixture();
    const controller = new AbortController();
    const entered = new EventEmitter();
    const pending = new Promise((resolve) => entered.once("ready", resolve));
    env.wait = (...args) => { entered.emit("ready"); return require("node:timers/promises").setTimeout(...args); };
    const task = env.runAgent("bot", "等待", { signal: controller.signal });
    await pending;
    if (kind === "replaced") env.inst._runningScript = { name: "巡检", urgent: true };
    if (kind === "world") env.inst._worldEpoch++;
    controller.abort();
    await assert.rejects(task);
    assert.equal(env.events.includes("stop 巡检"), kind === "owned");
    assert.equal(env.requests.length, 1);
  }
});

test("等待旧槽释放时取消或被同名任务接管，不保存、不启动下一轮", async () => {
  for (const cancel of [true, false]) {
    const env = fixture();
    const controller = new AbortController();
    env.inst.stopScript = () => env.events.push("stop");
    env.wait = async (ms) => {
      if (ms === 50) {
        env.inst._runningScript = { name: "巡检", urgent: true };
        if (cancel) controller.abort();
      }
    };
    await assert.rejects(env.runAgent("bot", "巡检", { signal: controller.signal }));
    assert.deepEqual(env.events, ["save 巡检", "start 巡检", "stop"]);
    assert.equal(env.inst._runningScript.urgent, true);
  }
});

test("真实脚本引擎配合模拟机器人，Agent 循环启动与取消都保留原续跑标记", async (context) => {
  const env = fixture();
  const { inst } = env;
  const io = { to: () => io, emit() {} };
  inst.bot = Object.assign(new EventEmitter(), inst.bot, { _client: new EventEmitter(), username: "tester" });
  Object.assign(inst, {
    io, _epoch: 1, config: { settings: { activeScript: "原任务" } }, timers: [], cleanupHooks: [],
    uiLog() {}, saveConfig: () => env.events.push("saveConfig"),
  });
  require("../src/modules/script_engine")(inst);
  context.after(() => { for (const cleanup of inst.cleanupHooks) cleanup(); });
  env.request = () => completion({ name: "临时", loop: true, trigger: { type: "damage" }, steps: [{ do: "wait_spawn" }] });
  const controller = new AbortController();
  const phases = [];
  const task = env.runAgent("bot", "巡检", {
    signal: controller.signal,
    onProgress(progress) {
      phases.push(progress.phase);
      if (progress.phase === "wait") {
        assert.equal(inst._runningScript.name, "临时");
        assert.equal(inst.config.settings.activeScript, "原任务");
        assert.equal(inst._scripts["临时"], undefined);
        controller.abort();
      }
    },
  });
  await assert.rejects(task, /取消/);
  await require("node:timers/promises").setImmediate();
  assert.deepEqual(phases, ["observe", "generate", "run", "wait"]);
  assert.deepEqual(env.events, []);
  assert.equal(inst._runningScript, null);
  assert.equal(inst.config.settings.activeScript, "原任务");
  await env.runAgent("bot", "巡检", { maxRounds: 1 });
  assert.equal(inst._runningScript.name, "临时");
  inst._worldEpoch++;
  inst.bot.emit("spawn");
  await require("node:timers/promises").setImmediate();
  assert.equal(inst._runningScript, null);
  assert.equal(inst.bot.listenerCount("spawn"), 0);
  assert.equal(inst.config.settings.activeScript, "原任务");
});

test("后续评估失败时回收自己的临时任务，已被接管的脚本不受影响", async () => {
  for (const replaced of [false, true]) {
    const env = fixture();
    env.wait = async () => {};
    env.request = () => {
      if (env.requests.length === 1) return completion(script());
      if (replaced) env.inst._runningScript = { name: "手动脚本" };
      throw new Error("timeout");
    };
    await assert.rejects(env.runAgent("bot", "巡检"));
    assert.equal(env.events.includes("stop 巡检"), !replaced);
    assert.equal(env.inst._runningScript?.name, replaced ? "手动脚本" : undefined);
  }
});

test("模型实际请求含 GUI 与生效规则的精简摘要，排除背包槽、服务器身份、敏感命令及日志", async () => {
  const env = fixture();
  const hidden = "do-not-export";
  let extraReads = 0;
  const unrelated = () => { extraReads++; return []; };
  env.manager.getRecentChat = unrelated;
  env.manager.getRecentOps = unrelated;
  env.inst.getScoreboard = unrelated;
  env.inst.bot.findBlocks = unrelated;
  env.inst.bot.registry = { blocksArray: [{ name: "sign", id: 1 }] };
  env.inst.savedLocations = [{ id: hidden, name: "起点", x: 1, y: 2, z: 3, command: hidden, steps: [{ do: "log", msg: hidden }] }];
  env.inst.getWindow = () => ({
    title: hidden, automatedBy: hidden, inventoryStart: 3,
    slots: [{ name: "§a领奖", lore: hidden }, { name: "/login private-pass" }, null, { name: hidden }],
  });
  env.packs = [{
    id: hidden, name: hidden, matchHost: ["local.invalid"], scripts: [script(hidden)], modMenu: { protocol: hidden },
    quickActions: [
      { kind: "cmd", id: hidden, label: "回城", command: hidden },
      { kind: "script", id: hidden, label: "签到", script: hidden },
      { kind: "mod_key", id: hidden, label: "商店", provider: hidden, key: hidden },
      { kind: "cmd", id: hidden, label: "local.invalid", command: hidden },
    ],
  }];
  await env.generateScript("bot", "看菜单");
  await env.runAgent("bot", "看菜单", { maxRounds: 1 });
  assert.equal(extraReads, 0);
  for (const { body, redirect } of env.requests) {
    assert.equal(redirect, "error");
    const payload = JSON.stringify(body);
    assert.doesNotMatch(payload, /do-not-export|local\.invalid|private-pass|fake-api-secret|tester|matchHost|automatedBy/);
    const state = JSON.parse(body.messages[1].content.split("\n")[1]);
    assert.deepEqual(state.gui, [{ slot: 0, name: "领奖" }]);
    assert.deepEqual(state.ruleActions, [
      { kind: "cmd", label: "回城" }, { kind: "script", label: "签到" }, { kind: "mod_key", label: "商店" },
    ]);
    assert.deepEqual(state.savedLocations, ["起点(1,2,3)"]);
  }
});

test("完整观测保留界面字段，过滤私密聊天和地点脚本，缓存按世界失效", () => {
  const env = fixture();
  const { inst, position } = env;
  env.manager.getRecentChat = () => ["普通聊天", "§c/login abc123", "/reg abc123 abc123", "pwd=private-pass", "/tell abc abc123"];
  env.manager.getRecentOps = () => ["Bearer abc123", "token=abc123"];
  inst.savedLocations = [{ id: "one", name: "家", x: 2, command: "abc123", steps: [{ do: "cmd", cmd: "abc123" }] }];
  inst.bot.version = "fixture";
  inst.bot.registry = { blocksArray: [{ id: 1, name: "oak_sign" }] };
  let scans = 0;
  inst.bot.findBlocks = ({ matching }) => { assert.deepEqual(matching, [inst._worldEpoch]); scans++; return [position]; };
  inst.bot.blockAt = () => ({ signText: `世界${inst._worldEpoch}` });
  for (let index = 100; index > 0; index--) {
    inst.bot.entities[`entity${index}`] = {
      name: `mob${index}`, kind: "Hostile", position: { ...position, distanceTo: () => index / 10 },
    };
  }
  const obs = env.buildObservation("bot");
  assert.equal(obs.self.food, 20);
  assert.equal(obs.recentChat[0], "普通聊天");
  assert.doesNotMatch(JSON.stringify(obs), /private-pass|abc123/);
  assert.equal(obs.savedLocations[0].stepCount, 1);
  assert.equal(obs.nearbyEntities.length, 20);
  assert.equal(obs.threats.hostileCount, 100);
  assert.equal(obs.threats.nearest.name, "mob1");
  assert.equal(env.buildObservation("bot").signs[0].text, "世界1");
  assert.equal(scans, 1);
  inst._worldEpoch++;
  inst.bot.registry = { blocksArray: [{ id: 2, name: "oak_sign" }] };
  assert.equal(env.buildObservation("bot").signs[0].text, "世界2");
  assert.equal(scans, 2);
});

test("多轮只保留上一轮脚本，模型输出和轮次均有界，提前完成准确报告轮数", async () => {
  const env = fixture();
  env.wait = async (ms) => { assert.equal(ms, 60000); };
  env.request = () => {
    const round = env.requests.length;
    if (round === 4) return completion({ done: true, evaluation: "已到达" });
    return completion({ ...script(`round-${round}`), description: "irrelevant".repeat(4000) });
  };
  const result = await env.runAgent("bot", "出发", { maxRounds: 100, waitSec: 100 });
  assert.equal(result.rounds, 4);
  assert.equal(result.script.name, "round-3");
  assert.equal(result.evaluation, "已到达");
  assert.deepEqual(env.events, [
    "save round-1", "start round-1", "stop round-1", "save round-2", "start round-2", "stop round-2",
    "save round-3", "start round-3",
  ]);
  for (const { body } of env.requests) {
    assert.equal(body.messages.length, 2);
    assert.doesNotMatch(JSON.stringify(body), /irrelevant/);
    assert.ok(body.messages[1].content.length < 12000);
  }
  assert.match(env.requests[3].body.messages[1].content, /round-3/);
  assert.doesNotMatch(env.requests[3].body.messages[1].content, /round-[12]/);
});

test("模型错误、无效 JSON、超大分块、敏感内容和超长输入均不泄露或执行", async () => {
  const env = fixture();
  const privateText = "fake-api-secret";
  for (const reply of [
    () => new Response(privateText, { status: 403 }),
    () => { throw new Error(privateText); },
    () => new Response(`bad ${privateText}`),
    () => completion(`{bad ${privateText}}`),
    () => completion(script(privateText)),
    () => completion("x".repeat(65537)),
    () => new Response(new Uint8Array(256 * 1024 + 1)),
  ]) {
    env.request = reply;
    const { res, done } = env.post("generate", { goal: "巡检" });
    await done;
    assert.equal(res.code, 400);
    assert.doesNotMatch(res.data.error, /fake-api-secret/);
  }
  const calls = env.requests.length;
  for (const goal of ["x".repeat(4001), "/login hidden", "private-pass", privateText]) {
    await assert.rejects(env.generateScript("bot", goal));
  }
  assert.equal(env.requests.length, calls);
  assert.deepEqual(env.events, []);
});

test("切换模型服务来源不会自动转发旧密钥，同源修改和显式清除保持兼容", () => {
  const env = fixture();
  assert.equal(env.saveAiConfig({ baseUrl: "https://example.invalid/v2", apiKey: "" }).apiKey, "fake-api-secret");
  assert.equal(env.saveAiConfig({ baseUrl: "https://other.invalid", apiKey: "" }).apiKey, "");
  assert.equal(env.saveAiConfig({ apiKey: "new-secret" }).apiKey, "new-secret");
  assert.equal(env.saveAiConfig({ apiKey: "-" }).apiKey, "");
});
