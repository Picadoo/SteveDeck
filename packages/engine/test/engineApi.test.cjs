const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { setImmediate: flush } = require("node:timers/promises");
const ts = require("typescript");
const protocol = require("@mcbot/protocol");

const src = path.resolve(__dirname, "../src");
const compiled = new Map();
const sources = new Set([
  "server", "api/ack", "api/aiRoutes", "api/handlers", "api/scriptHandlers", "net/httpCompress",
  "utils/observe", "utils/botStats", "utils/safeText", "utils/scriptValidation",
]);
const script = (name = "巡检") => ({ name, steps: [{ do: "wait", s: 1 }] });

function compile(name) {
  if (compiled.has(name)) return compiled.get(name);
  const source = fs.readFileSync(path.join(src, `${name}.ts`), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const factory = new Function("exports", "require", "__dirname", "fetch", "globalThis", "global", outputText);
  compiled.set(name, factory);
  return factory;
}

function fixture() {
  const events = [];
  const lib = {};
  const position = { x: 1, y: 2, z: 3, offset() { return this; }, distanceTo() { return 2; } };
  const inst = {
    bot: {
      game: { dimension: "overworld" }, entity: { position }, health: 20, food: 20,
      inventory: { slots: Array(46).fill(null), items: () => [] }, entities: {}, players: {},
    },
    _worldEpoch: 1, _connEpoch: 1, _scripts: Object.create(null), _runningScript: null,
    preloadScripts(scripts) { this._scripts = { ...scripts }; events.push("preload"); },
    tryStartScript(name) {
      assert.ok(Object.hasOwn(this._scripts, name));
      assert.equal(this._runningScript, null);
      events.push(`start ${name}`);
      this._runningScript = { name };
      return { success: true };
    },
    startScript() { assert.fail("不能使用无返回值的旧启动接口"); },
    stopScript() { this._runningScript = null; },
  };
  const manager = {
    init() {}, startAll() {},
    buildSnapshot: () => [], getLogHistorySnapshot: () => [], getConfigs: () => [],
    getInstance: (id) => id === "bot" ? inst : undefined,
    getConfig: (id) => id === "bot" ? { id, username: "tester", host: "local.invalid", loginPassword: "private-pass" } : undefined,
    getRecentChat: () => [], getRecentOps: () => [],
    loadScripts: () => lib, saveScripts: () => events.push("persist"),
    eachInstance: (callback) => callback(inst),
  };
  const blocked = [];
  function deny(operation) {
    blocked.push(operation);
    assert.fail(`不允许访问 ${operation}`);
  }
  const globals = { fetch: () => deny("fetch") };
  const modules = {
    "@mcbot/protocol": protocol,
    botManager: { botManager: manager },
    "api/moduleHandlers": { registerModuleHandlers() {} },
    "utils/chatSafety": {}, "utils/items": require("../src/utils/items"),
    "utils/useItemBatch": require("../src/utils/useItemBatch"),
  };
  function load(name) {
    if (Object.hasOwn(modules, name)) return modules[name];
    if (!sources.has(name)) return deny(name);
    const exports = modules[name] = {};
    const localRequire = (key) => load(key.startsWith(".") ? path.posix.join(path.posix.dirname(name), key) : key);
    compile(name)(exports, localRequire, src, globals.fetch, globals, globals);
    return exports;
  }
  const socket = new EventEmitter();
  load("api/handlers").registerHandlers({}, socket);
  function command(key, payload) {
    let result;
    assert.ok(socket.emit(key, payload, (ack) => { result = ack; }), key);
    return result;
  }
  async function startHttp() {
    const server = new EventEmitter();
    server.listen = (_port, _host, ready) => ready();
    const files = new Proxy({}, {
      get: (_target, key) => (file) => {
        if (key === "existsSync" && path.basename(file) === "index.html") return false;
        return deny(`fs.${key}(${file})`);
      },
    });
    Object.assign(modules, {
      "../package.json": { version: "fixture" },
      path, crypto: require("node:crypto"), zlib: require("node:zlib"),
      fs: { __esModule: true, default: files },
      http: { createServer: () => server, get: () => deny("http.get"), request: () => deny("http.request") },
      express: require("express"), cors: require("cors"),
      "socket.io": { Server: class extends EventEmitter { use() {} } },
      "express-rate-limit": () => (_req, _res, next) => next(),
      "config/token": {}, "net/connectionInfo": {}, "notify/webhook": {}, "rulePacks/store": {},
      "textures/icons": { registerTextureRoutes() {} },
      "viewer/viewerServer": { registerViewerServer() {} },
    });
    const engine = await load("server").startEngine({ port: 0, token: "fixture" });
    return engine.app;
  }
  return { events, blocked, inst, manager, lib, position, startHttp, command, load };
}

function request(app, method, url, body, token = "fixture") {
  const req = new http.IncomingMessage(new PassThrough());
  req.method = method;
  req.url = url;
  req.headers = { authorization: `Bearer ${token}` };
  if (body !== undefined) {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    req.headers["content-type"] = "application/json";
    req.headers["content-length"] = String(Buffer.byteLength(text));
    req.push(Buffer.from(text));
  }
  req.complete = true;
  req.push(null);
  const res = new http.ServerResponse(req);
  return new Promise((resolve, reject) => {
    res.end = (data) => {
      resolve({ status: res.statusCode, type: res.getHeader("content-type"), data: JSON.parse(String(data)) });
      return res;
    };
    app.handle(req, res, (error) => reject(error || new Error(`未匹配 ${method} ${url}`)));
  });
}

test("批量使用可保存回读和启动，非法参数与未知动作不能运行", () => {
  const env = fixture();
  const name = "批量示例";
  const save = step => env.command("script:save", { script: { name, steps: [step] } });
  const start = () => env.command("script:start", { id: "bot", name });
  assert.ok(save({ do: "unknown_example" }).data.warnings.some(issue => issue.code === "unknown_do"));
  assert.equal(start().ok, false);
  const step = { do: "use_item", batch: { items: ["演示物品"], buttons: ["确认"] } };
  assert.equal(save({ ...step, batch: { items: [] } }).ok, false);
  assert.equal(save(step).ok, true);
  assert.deepEqual(env.command("script:detail", { name }).data.steps, [step]);
  assert.equal(start().ok, true);
});

test("内置 AI 已移除，旧 API 在鉴权后返回 410，不读写配置、不联网、不触碰机器人和脚本库", async () => {
  const env = fixture();
  const app = await env.startHttp();
  for (const key of Object.keys(env.manager)) {
    env.manager[key] = () => { env.events.push(key); assert.fail(key); };
  }
  const payload = { goal: "巡检", apiKey: "private-key", script: script(), run: true };
  for (const [method, url, body] of [
    ["GET", "/api/ai"], ["GET", "/api/ai/config"], ["POST", "/api/ai/config", payload],
    ["POST", "/api/ai/generate/bot", payload], ["POST", "/api/ai/agent/bot", payload],
    ["POST", "/api/ai/script/bot", payload], ["POST", "/api/ai/script/bot", { ...payload, run: false }],
    ["POST", "/api/ai/config", "{"],
  ]) {
    assert.equal((await request(app, method, url, body, "invalid")).status, 401, url);
    const result = await request(app, method, url, body);
    assert.equal(result.status, 410, url);
    assert.match(result.type, /^application\/json/);
    assert.deepEqual(result.data, { ok: false, error: "内置 AI 功能已移除" });
  }
  assert.deepEqual(env.events, []);
  assert.deepEqual(env.lib, {});
  assert.deepEqual(env.blocked, []);
});

test("REST 与 ai:observe 返回相同快照，GUI 探查保留候选列表和点击路径", async () => {
  const env = fixture();
  const app = await env.startHttp();
  const snapshot = env.command("ai:observe", { id: "bot" });
  assert.equal(snapshot.ok, true);
  const observed = await request(app, "GET", "/api/observe/bot");
  assert.equal(observed.status, 200);
  assert.deepEqual(observed.data, JSON.parse(JSON.stringify(snapshot.data)));
  assert.equal((await request(app, "GET", "/api/observe/missing")).status, 404);
  assert.equal((await request(app, "POST", "/api/explore/missing")).status, 404);
  env.inst.listMenuCandidates = () => ["菜单"];
  env.inst.exploreMenuItem = async (item, options) => {
    env.events.push({ item, options });
    return { title: "商店" };
  };
  const options = { keep: true, clickPath: ["商店"] };
  const body = { item: "菜单", ...options };
  assert.equal((await request(app, "POST", "/api/explore/bot", body, "invalid")).status, 401);
  assert.deepEqual((await request(app, "POST", "/api/explore/bot")).data, { candidates: ["菜单"] });
  assert.deepEqual((await request(app, "POST", "/api/explore/bot", body)).data, { title: "商店" });
  assert.deepEqual(env.events, [{ item: "菜单", options }]);
  assert.deepEqual(env.blocked, []);
});

test("自定义 JS 的 api.observe() 读取当前机器人的本地快照", async () => {
  const env = fixture();
  const source = fs.readFileSync(path.join(src, "modules/custom_js.js"), "utf8");
  const runtime = {};
  const imports = {
    "mineflayer-pathfinder": {}, mineflayer: {}, vec3: {}, "../utils/gotoWithTimeout": {},
    "../utils/observe": env.load("utils/observe"),
  };
  const mount = new Function("module", "require", "process", source);
  mount(runtime, (key) => imports[key] ?? assert.fail(key), { env: { ENGINE_ALLOW_JS: "1" } });
  env.inst.config = { id: "bot" };
  env.inst.uiLog = () => {};
  runtime.exports(env.inst);
  const started = env.inst.runCustomJs("快照", "bot.snapshot = api.observe()");
  assert.equal(started.ok, true);
  await flush();
  const snapshot = env.inst.bot.snapshot;
  assert.equal(snapshot.bot.id, "bot");
  assert.equal(snapshot.modules.runningScript, "JS:快照");
  assert.deepEqual(snapshot.self, env.command("ai:observe", { id: "bot" }).data.self);
  assert.deepEqual(env.blocked, []);
});

test("Socket 允许未完成草稿保存，拒绝错误脚本启动并关闭无效草稿的自动触发", () => {
  const env = fixture();
  const bad = { name: " 草稿 ", steps: [{ do: "repeat", times: 2, steps: [{ do: "goto" }] }] };
  const saved = env.command("script:save", { script: bad });
  assert.equal(saved.ok, true);
  assert.ok(saved.data.warnings.some((issue) => issue.code === "invalid_goto"));
  assert.match(env.command("script:start", { id: "bot", name: "草稿" }).error, /坐标/);
  assert.deepEqual(env.events, ["persist", "preload"]);
  const empty = { name: "空草稿", steps: [] };
  assert.equal(env.command("script:save", { script: empty }).ok, true);
  assert.equal(env.command("script:start", { id: "bot", name: empty.name }).ok, false);
  const disabledDraft = { ...bad, trigger: { type: "damage" } };
  const result = env.command("script:save", { script: disabledDraft });
  assert.ok(result.data.warnings.some((issue) => issue.code === "disabled_draft"));
  assert.equal(env.lib["草稿"].enabled, false);
});

test("导入的带空格脚本按原键查询、修改、运行和删除，不影响另一份脚本", () => {
  const env = fixture();
  const original = env.lib.A = script("A");
  const imported = env.lib[" A "] = script(" A ");
  assert.equal(env.command("script:detail", { name: " A " }).data, imported);
  assert.equal(env.command("script:save", { script: { ...imported, description: "updated" } }).ok, true);
  assert.equal(env.lib[" A "].description, "updated");
  assert.equal(env.command("script:start", { id: "bot", name: " A " }).ok, true);
  assert.equal(env.inst._runningScript.name, " A ");
  assert.equal(env.command("script:delete", { name: " A " }).ok, true);
  assert.equal(env.command("script:detail", { name: " A " }).data, null);
  env.command("script:delete", { name: " A " });
  assert.equal(env.lib.A, original);
  const longName = "B".repeat(120);
  env.lib[longName] = script(longName);
  assert.equal(env.command("script:delete", { name: longName }).ok, true);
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
    assert.equal(env.command("script:save", { script: value }).ok, false);
  }
  assert.deepEqual(env.events, []);
  assert.deepEqual(env.lib, {});
});

test("Socket 报告启动拒绝，隐藏内部异常和口令，不回退到旧启动接口", () => {
  const env = fixture();
  const start = () => env.command("script:start", { id: "bot", name: "巡检" });
  env.inst.tryStartScript = () => ({ success: false, error: "槽位繁忙" });
  assert.equal(env.command("script:save", { script: script() }).ok, true);
  assert.deepEqual(env.events, ["persist", "preload"]);
  assert.deepEqual(start(), { ok: false, error: "槽位繁忙" });
  env.inst.config = { password: "private-pass" };
  env.inst.tryStartScript = () => ({ success: false, error: "错误 private-pass" });
  assert.deepEqual(start(), { ok: false, error: "[已隐藏]" });
  env.inst.tryStartScript = () => { throw new Error("private-pass"); };
  assert.deepEqual(start(), { ok: false, error: "脚本启动失败" });
  delete env.inst.tryStartScript;
  assert.match(start().error, /未就绪/);
  env.manager.saveScripts = () => { throw new Error("private-pass"); };
  assert.deepEqual(env.command("script:save", { script: script() }), { ok: false, error: "保存脚本失败" });
});

test("TAB 经 Mineflayer 玩家包和 Socket 返回完整名单，保留队伍样式并跟随改名、移除和重登", () => {
  const env = fixture();
  const mineflayer = require("node:module").createRequire(require.resolve("mineflayer"));
  const registry = mineflayer("prismarine-registry")("1.12.2");
  const client = new EventEmitter();
  const bot = Object.assign(new EventEmitter(), env.inst.bot, {
    version: "1.12.2", registry, supportFeature: registry.supportFeature, _client: client,
  });
  env.inst.bot = bot;
  mineflayer("./lib/plugins/entities")(bot);
  mineflayer("./lib/plugins/team")(bot);
  env.inst.cleanupHooks = [];
  require("../src/utils/perfPolicy").attachPlayerLookup(env.inst);
  const players = () => env.command("ai:observe", { id: "bot" }).data.playersDisplay;
  const data = Array.from({ length: 128 }, (_, index) => ({
    uuid: `uuid-${index}`, name: `User${index}`, ping: 20,
    displayName: index % 2 ? JSON.stringify({ text: `称号${index}`, color: "gold" }) : null,
  }));
  client.emit("player_info", { action: "add_player", data });
  client.emit(bot.supportFeature("teamUsesScoreboard") ? "scoreboard_team" : "teams", {
    team: "green", mode: 0, name: "示例", formatting: -1, prefix: "§a[组] ", suffix: " !", players: ["User2", "User3"],
  });
  const first = players();
  assert.deepEqual(first.map(row => row.name), data.map(row => row.name));
  assert.equal(first[0].display, "User0");
  assert.equal(first[2].display.replace(/§./g, ""), "[组] User2 !");
  assert.equal(first[3].display, "§6称号3");
  assert.equal(first[127].display, "§6称号127");
  client.emit("player_info", { action: "update_display_name", data: [{ uuid: "uuid-0", displayName: '"新名字"' }] });
  client.emit("player_info", { action: "remove_player", data: [{ uuid: "uuid-127" }] });
  const next = players();
  assert.equal(next.length, 127);
  assert.equal(next[0].display, "新名字");
  assert.equal(first[0].display, "User0");
  client.emit("login", { entityId: 100 });
  assert.deepEqual(players(), []);
  env.inst.cleanupHooks[0]();
});

test("TAB 跳过未列出的玩家和继承属性，单行损坏不影响后续行，原名和展示名均脱敏", () => {
  const env = fixture();
  env.inst.bot.players = Object.assign(Object.create({ ghost: { username: "ghost" } }), {
    hidden: { username: "hidden", listed: false },
    unlisted: { username: "unlisted", listed: 0 },
    absent: null,
    empty: { username: "empty", displayName: "§a§r " },
    broken: { username: "broken", get displayName() { throw Error("fixture"); } },
    masked: { username: "private-pass", displayName: "§b/login fixture" },
    listed: { username: "listed", listed: 1 },
  });
  env.inst.bot.teamMap = { empty: { displayName() { throw Error("fixture"); } } };
  assert.deepEqual(env.command("ai:observe", { id: "bot" }).data.playersDisplay, [
    { name: "empty", display: "empty" }, { name: "broken", display: "broken" },
    { name: "[已隐藏]", display: "[已隐藏]" }, { name: "listed", display: "listed" },
  ]);
});

test("ai:observe 返回本地快照，过滤私密聊天和地点脚本，缓存按世界失效", () => {
  const env = fixture();
  const { inst, position } = env;
  const observe = () => env.command("ai:observe", { id: "bot" }).data;
  env.manager.getRecentChat = () => ["普通聊天", "§c/login abc123", "/reg abc123 abc123", "pwd=private-pass", "/tell abc abc123"];
  env.manager.getRecentOps = () => ["Bearer abc123", "token=abc123"];
  inst.savedLocations = [{ id: "one", name: "家", x: 2, command: "abc123", steps: [{ do: "cmd", cmd: "abc123" }] }];
  inst.bot.version = "fixture";
  inst.bot.registry = { blocksArray: [{ id: 1, name: "oak_sign" }] };
  inst.bot.tablist = { header: "玩家列表" };
  inst.getScoreboard = () => ({ sidebar: ["积分"] });
  let scans = 0;
  inst.bot.findBlocks = ({ matching }) => { assert.deepEqual(matching, [inst._worldEpoch]); scans++; return [position]; };
  inst.bot.blockAt = () => ({ signText: `世界${inst._worldEpoch}` });
  for (let index = 100; index > 0; index--) {
    inst.bot.entities[`entity${index}`] = {
      name: `mob${index}`, kind: "Hostile", position: { ...position, distanceTo: () => index / 10 },
    };
  }
  const obs = observe();
  assert.equal(obs.self.food, 20);
  assert.equal(obs.serverText.tablistHeader, "玩家列表");
  assert.deepEqual(obs.scoreboard.sidebar, ["积分"]);
  assert.equal(obs.recentChat[0], "普通聊天");
  assert.doesNotMatch(JSON.stringify(obs), /private-pass|abc123/);
  assert.equal(obs.savedLocations[0].stepCount, 1);
  assert.equal(obs.nearbyEntities.length, 20);
  assert.equal(obs.threats.hostileCount, 100);
  assert.equal(obs.threats.nearest.name, "mob1");
  assert.equal(observe().signs[0].text, "世界1");
  assert.equal(scans, 1);
  inst._worldEpoch++;
  inst.bot.registry = { blocksArray: [{ id: 2, name: "oak_sign" }] };
  assert.equal(observe().signs[0].text, "世界2");
  assert.equal(scans, 2);
  inst.bot = null;
  assert.equal(observe().bot.online, false);
  assert.equal(env.command("ai:observe", { id: "missing" }).ok, false);
  assert.deepEqual(env.blocked, []);
});
