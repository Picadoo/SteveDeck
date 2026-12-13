const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

test("网页入口复验缓存、哈希资源强缓存，旧构建残留的源码映射不可下载", async (context) => {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, "stevedeck-web-"));
  const original = { ...process.env };
  process.env.MCBOT_DATA_DIR = path.join(root, "data");
  process.env.MCBOT_UI_DIST = path.join(root, "ui");
  process.env.ENGINE_HOST = "127.0.0.1";
  const assets = path.join(process.env.MCBOT_UI_DIST, "assets");
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(root, "ui/index.html"), "<html>client</html>");
  fs.writeFileSync(path.join(assets, "index-abc.js"), "void 0");
  fs.writeFileSync(path.join(assets, "index-abc.js.map"), "source");
  const { startEngine } = require("../dist/server.js");
  const { botManager } = require("../dist/botManager.js");
  const engine = await startEngine({ port: 0, token: "fixture" });
  context.after(async () => {
    await botManager.shutdown();
    await engine.io.close();
    await require("../dist/utils/logger.js").drain();
    for (const key of ["MCBOT_UI_DIST", "MCBOT_DATA_DIR", "ENGINE_HOST"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    if (path.dirname(root) === temp && fs.realpathSync(root) === root) fs.rmSync(root, { recursive: true });
  });
  const base = `http://127.0.0.1:${engine.server.address().port}`;
  const get = (url, headers = {}) => fetch(base + url, { headers: { accept: "text/html", ...headers } });
  for (const url of ["/", "/index.html", "/client/overview"]) {
    const home = await get(url);
    assert.equal(await home.text(), "<html>client</html>");
    assert.equal(home.headers.get("cache-control"), "no-cache");
  }
  const js = await get("/assets/index-abc.js");
  assert.match(js.headers.get("cache-control"), /max-age=2592000, immutable/);
  assert.equal(await js.text(), "void 0");
  for (const url of ["/assets/index-abc.js.map", "/assets/index-abc.js%2Emap?version=1"]) {
    const response = await get(url);
    assert.equal(response.status, 404);
    assert.doesNotMatch(await response.text(), /source|client/);
  }
});
