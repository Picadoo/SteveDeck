const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const temp = fs.realpathSync(os.tmpdir());
const dir = fs.mkdtempSync(path.join(temp, "stevedeck-logger-"));
process.env.MCBOT_DATA_DIR = dir;
const logger = require("../src/utils/logger.js");

test.after(async () => {
  await logger.drain();
  if (fs.realpathSync(dir) === dir && path.dirname(dir) === temp) fs.rmSync(dir, { recursive: true });
});

test("源码与编译版 logger 加载无磁盘副作用，默认日志落入工作目录 data/logs", () => {
  for (const build of ["src", "dist"]) {
    const file = require.resolve(`../${build}/utils/logger.js`);
    const env = { ...process.env };
    delete env.MCBOT_DATA_DIR;
    const result = spawnSync(process.execPath, ["-e", `
      const logger = require(${JSON.stringify(file)});
      const assert = require("node:assert/strict");
      assert.equal(logger._rotateTimer, null);
      assert.equal(logger.logDir, require('node:path').resolve('data', 'logs'));
      assert.equal(require('node:fs').existsSync('data'), false);
      logger.info("test-${build}");
    `], { cwd: dir, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const logDir = path.join(dir, "data", "logs");
    const [name] = fs.readdirSync(logDir);
    assert.match(fs.readFileSync(path.join(logDir, name), "utf8"), new RegExp(`test-${build}`));
    fs.unlinkSync(path.join(logDir, name));
    fs.rmdirSync(logDir);
    fs.rmdirSync(path.join(dir, "data"));
  }
});

test("drain 等待已提交的异步追加，保留同文件写入顺序", async (context) => {
  const file = path.join(dir, "logs", "pending.log");
  const append = fs.promises.appendFile;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  context.mock.method(fs.promises, "appendFile", async (...args) => {
    await gate;
    return append(...args);
  });
  logger._enqueueFile(file, "first");
  logger.flush();
  logger._enqueueFile(file, "second");
  let ended = false;
  const draining = logger.drain().then((saved) => { ended = true; return saved; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ended, false);
  release();
  assert.equal(await draining, true);
  assert.equal(fs.readFileSync(file, "utf8"), "first\nsecond\n");
  assert.equal(logger._pending.size, 0);
  assert.equal(logger._rotateTimer, null);
});

test("持续写入错误会退避并按字节限制积压，关停报告截断并保留最新行", async (context) => {
  const isolated = new logger.constructor();
  isolated.maxBufferBytes = 8192;
  const file = path.join(dir, "logs", "limited.log");
  const failure = context.mock.method(fs, "mkdirSync", () => { throw new Error("ENOSPC"); });
  context.mock.method(console, "error", () => {});
  for (let index = 0; index < 200; index++) {
    isolated._enqueueFile(file, `${"测试".repeat(100)}-${index}`);
    assert.ok(Buffer.byteLength(isolated._fileBuffers.get(file)) <= isolated.maxBufferBytes);
  }
  assert.equal(failure.mock.callCount(), 1);
  failure.mock.restore();
  assert.equal(await isolated.drain(), false);
  assert.match(fs.readFileSync(file, "utf8"), /-199\n$/);
  assert.equal(isolated._bufferBytes.size, 0);
  assert.equal(await isolated.drain(), true);
});

test("连续跨日写盘故障时待写文件数有上限，失败可见且能恢复", async (context) => {
  const isolated = new logger.constructor();
  const failure = context.mock.method(fs, "mkdirSync", () => { throw new Error("ENOSPC"); });
  context.mock.method(console, "error", () => {});
  let day = 0;
  context.mock.method(Date, "now", () => day * 86400000);
  for (day = 0; day < 30; day++) {
    isolated._writeToFile("ERROR", `day-${day}`);
    isolated.flush();
    assert.ok(isolated._fileBuffers.size <= 4);
    assert.equal(isolated._fileBuffers.size, isolated._bufferBytes.size);
  }
  assert.equal(await isolated.drain(), false);
  failure.mock.restore();
  assert.equal(await isolated.drain(), true);
  assert.equal(isolated._fileBuffers.size, 0);
  assert.match(fs.readFileSync(path.join(isolated.logDir, "1970-01-30-error.log"), "utf8"), /day-29/);
});
