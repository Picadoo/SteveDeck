const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const parent = fs.realpathSync(os.tmpdir());
const root = fs.mkdtempSync(path.join(parent, "stevedeck-rule-cache-"));
const originalDir = process.env.MCBOT_DATA_DIR;
process.env.MCBOT_DATA_DIR = root;
const store = require("../src/rulePacks/store");

test.beforeEach(() => {
  process.env.MCBOT_DATA_DIR = fs.mkdtempSync(path.join(root, "data-"));
});
test.after(() => {
  if (originalDir === undefined) delete process.env.MCBOT_DATA_DIR;
  else process.env.MCBOT_DATA_DIR = originalDir;
  if (path.dirname(root) === parent && fs.realpathSync(root) === root) fs.rmSync(root, { recursive: true });
});

const pack = { id: "demo", name: "Demo", matchHost: ["*.test:25566"] };

test("热缓存不访问文件系统，绑定随原地配置变更失效", (context) => {
  assert.equal(store.hasRulePacks(), false);
  const summary = store.saveRulePack(pack);
  const config = { host: "play.test", port: 25566, settings: { rulePackIds: [], disabledRulePackIds: [] } };
  const resolve = () => store.resolveRulePacksForBot(config);
  const first = resolve();
  assert.equal(first.length, 1);
  first.pop();
  for (const method of ["existsSync", "mkdirSync", "statSync", "readdirSync", "readFileSync", "writeFileSync"]) {
    context.mock.method(fs, method, () => assert.fail(`热路径调用了 fs.${method}`));
  }
  assert.equal(resolve()[0].id, pack.id);
  assert.equal(store.getRulePackRev(pack.id), summary.rev);
  assert.equal(store.getRulePack(pack.id).name, pack.name);
  assert.equal(store.getAllRulePacks().length, 1);
  assert.equal(store.hasRulePacks(), true);
  assert.deepEqual(store.listRulePacks(), [summary]);
  assert.deepEqual(store.saveRulePack(pack), summary);
  config.port = 25565;
  assert.deepEqual(resolve(), []);
  config.port = 25566;
  config.host = "elsewhere.invalid";
  assert.deepEqual(resolve(), []);
  config.settings.rulePackIds.push(pack.id);
  assert.equal(resolve().length, 1);
  config.settings.disabledRulePackIds.push(pack.id);
  assert.deepEqual(resolve(), []);
  config.settings.disabledRulePackIds[0] = "other";
  assert.equal(resolve().length, 1);
  config.settings.rulePackIds.length = 0;
  assert.deepEqual(resolve(), []);
});

test("切换数据目录、显式重扫和 UI 覆盖删除刷新同一配置的绑定", () => {
  const firstDir = process.env.MCBOT_DATA_DIR;
  const dropDir = path.join(firstDir, "rule-packs");
  const file = path.join(dropDir, "other-name.json");
  const config = { host: "play.test", port: 25566 };
  const resolve = () => store.resolveRulePacksForBot(config);
  assert.deepEqual(resolve(), []);
  fs.mkdirSync(dropDir);
  fs.writeFileSync(file, JSON.stringify(pack));
  assert.deepEqual(resolve(), []);
  assert.equal(store.reloadRulePacks()[0].source, "file");
  assert.equal(resolve()[0].name, pack.name);
  assert.equal(store.saveRulePack(pack).source, "ui");
  fs.writeFileSync(file, JSON.stringify({ ...pack, name: "Updated" }));
  store.reloadRulePacks();
  assert.equal(resolve()[0].name, pack.name);
  assert.equal(store.deleteRulePack(pack.id), true);
  assert.equal(resolve()[0].name, "Updated");
  process.env.MCBOT_DATA_DIR = path.join(root, "another");
  assert.deepEqual(resolve(), []);
  process.env.MCBOT_DATA_DIR = firstDir;
  assert.equal(resolve()[0].name, "Updated");
  assert.equal(store.deleteRulePack(pack.id), true);
  assert.deepEqual(resolve(), []);
  assert.equal(fs.existsSync(file), false);
});

test("新增、覆盖和删除写盘失败时缓存、版本和磁盘均保留原值", (context) => {
  const original = store.saveRulePack(pack);
  const config = { settings: { rulePackIds: [pack.id, "new"] } };
  const current = store.resolveRulePacksForBot(config)[0];
  const file = path.join(process.env.MCBOT_DATA_DIR, "rule_packs.json");
  const disk = fs.readFileSync(file, "utf8");
  const rename = context.mock.method(fs, "renameSync", () => { throw new Error("rename failed"); });
  assert.throws(() => store.saveRulePack({ ...pack, id: "new" }), /rename failed/);
  assert.throws(() => store.saveRulePack({ ...pack, name: "Changed" }), /rename failed/);
  assert.throws(() => store.deleteRulePack(pack.id), /rename failed/);
  assert.equal(store.getRulePack("new"), null);
  assert.equal(store.getRulePack(pack.id), current);
  assert.equal(store.getRulePackRev(pack.id), original.rev);
  assert.deepEqual(store.resolveRulePacksForBot(config), [current]);
  assert.equal(fs.readFileSync(file, "utf8"), disk);
  assert.deepEqual(fs.readdirSync(process.env.MCBOT_DATA_DIR).filter((name) => name.endsWith(".tmp")), []);
  rename.mock.restore();
  assert.notEqual(store.saveRulePack({ ...pack, name: "Changed" }).rev, original.rev);
  assert.equal(store.resolveRulePacksForBot(config)[0].name, "Changed");
});

test("同步统计写入向调用方返回真实结果", (context) => {
  const data = { version: 1, updatedAt: 12, monitorStats: {}, bucketStates: {} };
  const rename = context.mock.method(fs, "renameSync", () => { throw new Error("rename failed"); });
  assert.equal(store.saveBotRulePackStats("demo", data), false);
  assert.deepEqual(fs.readdirSync(process.env.MCBOT_DATA_DIR), []);
  rename.mock.restore();
  assert.equal(store.saveBotRulePackStats("demo", data), true);
  assert.deepEqual(store.loadBotRulePackStats("demo"), data);
});
