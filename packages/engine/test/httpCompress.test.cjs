/* HTTP Gzip 压缩中间件单测（测编译产物 dist/net/httpCompress.js）：
   覆盖大 JSON gzip 压缩率与 Vary 头、小响应跳过、无 Accept-Encoding 跳过、二进制 PNG 跳过、SSE 流跳过及分块流式 JS 压缩。 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const express = require("express");
const { createHttpCompressMiddleware } = require("../dist/net/httpCompress.js");
const { EventEmitter } = require("node:events");

test("httpCompress：压缩中断时销毁响应，避免将残缺 gzip 当作成功响应", (context) => {
  const stream = new EventEmitter();
  stream.write = () => true;
  stream.destroy = () => { stream.destroyed = true; };
  const descriptor = Object.getOwnPropertyDescriptor(zlib, "createGzip");
  Object.defineProperty(zlib, "createGzip", { value: () => stream, configurable: true });
  context.after(() => Object.defineProperty(zlib, "createGzip", descriptor));
  const response = new EventEmitter();
  const headers = { "content-type": "text/plain" };
  Object.assign(response, {
    statusCode: 200,
    getHeader: (name) => headers[name.toLowerCase()],
    setHeader: (name, value) => { headers[name.toLowerCase()] = value; },
    removeHeader: (name) => { delete headers[name.toLowerCase()]; },
    write: () => true,
    end: () => assert.fail("broken gzip must not end successfully"),
    destroy(error) { this.destroyed = true; this.failure = error; this.emit("close"); },
  });
  createHttpCompressMiddleware()({ method: "GET", path: "/", headers: { "accept-encoding": "gzip" } }, response, () => {});
  response.write("fixture".repeat(1024));
  const error = Error("compression failed");
  stream.emit("error", error);
  assert.equal(response.failure, error);
  assert.equal(response.listenerCount("drain"), 0);
  assert.equal(stream.destroyed, true);
});

function requestRaw(port, path, headers = {}, opts = {}) {
  return new Promise((resolve, reject) => {
    const timeoutMs = opts.timeoutMs || 5000;
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      const chunks = [];
      let pausedOnce = false;
      res.on("data", (c) => {
        chunks.push(c);
        if (opts.slowConsumer && !pausedOnce) {
          pausedOnce = true;
          res.pause();
          setTimeout(() => res.resume(), 30);
        }
      });
      res.on("end", () => {
        clearTimeout(timer);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    const timer = setTimeout(() => {
      req.destroy(new Error(`requestRaw timeout after ${timeoutMs}ms: ${path}`));
    }, timeoutMs);
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

test("httpCompress：大 JSON/流式 JS 启用 gzip 压缩且大幅减重，小包/PNG/SSE/无协商头按原样透传", async () => {
  const app = express();
  app.use(createHttpCompressMiddleware());

  const bigObj = {
    bots: Array.from({ length: 40 }, (_, i) => ({
      id: `bot-${i}`,
      username: `Player_${i}`,
      host: "mc.example.com",
      online: true,
      note: "repeating-payload-for-compression-test",
    })),
  };
  const bigJsonStr = JSON.stringify(bigObj);

  app.get("/big.json", (_req, res) => {
    res.json(bigObj);
  });
  app.get("/small.json", (_req, res) => {
    res.json({ ok: true });
  });
  app.get("/icon.png", (_req, res) => {
    res.type("image/png").send(Buffer.alloc(2048, 0x89));
  });
  app.get("/api/ai/agent/1", (_req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.flushHeaders();
    res.write(`data: ${"x".repeat(1500)}\n\n`);
    res.end();
  });
  app.get("/bundle.js", (_req, res) => {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    const chunk = `console.log("stevedeck-asset-${"a".repeat(800)}");\n`;
    res.write(chunk);
    res.write(chunk);
    res.end();
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // 1. 大 JSON + Accept-Encoding: gzip -> gzip 压缩且体积 < 40%
    const rBig = await requestRaw(port, "/big.json", { "Accept-Encoding": "gzip, deflate" });
    assert.equal(rBig.status, 200);
    assert.equal(rBig.headers["content-encoding"], "gzip");
    assert.match(String(rBig.headers.vary || ""), /accept-encoding/i);
    assert.ok(rBig.body.byteLength < bigJsonStr.length * 0.4, `gzip 后体积应 <40%，实际 ${rBig.body.byteLength}/${bigJsonStr.length}`);
    assert.equal(zlib.gunzipSync(rBig.body).toString("utf8"), bigJsonStr);

    // 2. 小 JSON (< 1KB) 不压缩
    const rSmall = await requestRaw(port, "/small.json", { "Accept-Encoding": "gzip" });
    assert.equal(rSmall.status, 200);
    assert.equal(rSmall.headers["content-encoding"], undefined);
    assert.deepEqual(JSON.parse(rSmall.body.toString("utf8")), { ok: true });

    // 3. 客户端未声明 Accept-Encoding: gzip 时不压缩
    const rNoGzip = await requestRaw(port, "/big.json", { "Accept-Encoding": "identity" });
    assert.equal(rNoGzip.headers["content-encoding"], undefined);
    assert.equal(rNoGzip.body.toString("utf8"), bigJsonStr);

    // 4. 二进制 PNG 不压缩
    const rPng = await requestRaw(port, "/icon.png", { "Accept-Encoding": "gzip" });
    assert.equal(rPng.headers["content-encoding"], undefined);
    assert.equal(rPng.body.byteLength, 2048);

    // 5. SSE 流不压缩且可正常逐段接收
    const rSse = await requestRaw(port, "/api/ai/agent/1", { "Accept-Encoding": "gzip" });
    assert.equal(rSse.headers["content-encoding"], undefined);
    assert.ok(rSse.body.toString("utf8").includes(`data: ${"x".repeat(1500)}`));

    // 6. 分块流式 JS 资源启用 gzip 并无损还原
    const rJs = await requestRaw(port, "/bundle.js", { "Accept-Encoding": "gzip" });
    assert.equal(rJs.status, 200);
    assert.equal(rJs.headers["content-encoding"], "gzip");
    const expectedJs = `console.log("stevedeck-asset-${"a".repeat(800)}");\n`.repeat(2);
    assert.equal(zlib.gunzipSync(rJs.body).toString("utf8"), expectedJs);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("httpCompress：express.static 大文件（400KB+）流式 gzip 反压不卡死，慢消费者也能完整传输", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stevedeck-compress-static-"));
  try {
    // 构造 400KB+ 拟随机纹理/JS 内容（确保超过 64KB 读块与 16KB gzip 高水位并产生多段输出）
    const lines = [];
    let seed = 0x12345678;
    for (let i = 0; i < 12000; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      lines.push(`export const v_${i} = "${seed.toString(36)}_${(seed ^ i).toString(16)}";`);
    }
    const bigJs = `${lines.join("\n")}\n`;
    assert.ok(Buffer.byteLength(bigJs) > 400 * 1024);
    fs.writeFileSync(path.join(tmpDir, "app.bundle.js"), bigJs, "utf8");

    const app = express();
    app.use(createHttpCompressMiddleware());
    app.use(express.static(tmpDir));

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    try {
      const rFast = await requestRaw(port, "/app.bundle.js", { "Accept-Encoding": "gzip" }, { timeoutMs: 5000 });
      assert.equal(rFast.status, 200);
      assert.equal(rFast.headers["content-encoding"], "gzip");
      assert.equal(zlib.gunzipSync(rFast.body).toString("utf8"), bigJs);

      const rSlow = await requestRaw(
        port,
        "/app.bundle.js",
        { "Accept-Encoding": "gzip" },
        { timeoutMs: 5000, slowConsumer: true },
      );
      assert.equal(rSlow.status, 200);
      assert.equal(rSlow.headers["content-encoding"], "gzip");
      assert.equal(zlib.gunzipSync(rSlow.body).toString("utf8"), bigJs);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
