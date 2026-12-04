// 生成安卓自包含引擎包（engine-bundle.zip + engine-bundle.meta.json）：
//   用法: node prepare-bundle.mjs [full|slim]（默认 full：含 3D 视角与物品贴图，无原生 .node 依赖）
//   pnpm deploy（hoisted 扁平无符号链接）→ 删 bedrock 各版本数据 → 删服务端用不到的 canvas/three
//   → full 模式保留 prismarine-viewer 网页渲染服务、预修补 worker.js（零 60MB 内存驻留）并智能裁剪材质；
//     slim 模式移除 prismarine-viewer（极致轻量化纯挂机）
//   → 裁开发产物（src/test/@types/.d.ts/.map）→ 修补无 ICU 不兼容正则 → 打入 packages/ui/dist → 单文件 zip。
//
// 为什么压成单文件 zip 而不是散放 assets/：
//   node_modules 有数千个小文件，Android AssetManager 逐个解压耗时 20-40s；
//   单文件 engine-bundle.zip 配合 ZipInputStream 只需几秒，且首启/版本变更后才解压一次。
import { execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(appRoot, "../..");
const staging = path.join(appRoot, "engine-staging");
const assetsDir = path.join(appRoot, "app/src/main/assets");
const outZip = path.join(assetsDir, "engine-bundle.zip");
const outMeta = path.join(assetsDir, "engine-bundle.meta.json");

const rawVariant = (process.argv[2] || process.env.STEVEDECK_ANDROID_VARIANT || "full").toLowerCase().replace(/^--/, "");
const VARIANTS = ["full", "slim"];
if (!VARIANTS.includes(rawVariant)) {
  console.error(`[android-bundle] ❌ 非法模式 "${rawVariant}"，仅支持: full | slim`);
  process.exit(1);
}
const variant = rawVariant;
const log = (m) => console.log(`[android-bundle:${variant}] ${m}`);

function pkgDir(rootDir, name) {
  const flat = path.join(rootDir, "node_modules", name);
  if (fs.existsSync(path.join(flat, "package.json"))) return flat;
  const pnpmDir = path.join(rootDir, "node_modules", ".pnpm");
  if (fs.existsSync(pnpmDir)) {
    const hit = fs.readdirSync(pnpmDir).find((n) => n.startsWith(`${name}@`));
    if (hit) {
      const p = path.join(pnpmDir, hit, "node_modules", name);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

function countSymlinks(nmDir) {
  if (!fs.existsSync(nmDir)) return -1;
  let total = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isSymbolicLink()) total++;
      else if (e.isDirectory()) walk(fp);
    }
  };
  walk(nmDir);
  return total;
}

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDirSync(s, d);
    else fs.copyFileSync(s, d);
  }
}

// ===== 零依赖纯 Node.js ZIP 写入器（跨 Windows/Linux/macOS，兼容 Java ZipInputStream）=====
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function createZipFromDir(srcDir, zipPath) {
  const files = [];
  const walk = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, rel);
      else if (e.isFile()) files.push({ full, rel });
    }
  };
  walk(srcDir, "");

  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  const fd = fs.openSync(zipPath, "w");
  const central = [];
  let offset = 0;
  let uncompressedTotal = 0;

  try {
    for (const { full, rel } of files) {
      const raw = fs.readFileSync(full);
      uncompressedTotal += raw.length;
      const crc = crc32(raw);
      const deflated = zlib.deflateRawSync(raw, { level: 6 });
      const useDeflate = deflated.length < raw.length;
      const payload = useDeflate ? deflated : raw;
      const method = useDeflate ? 8 : 0;
      const nameBuf = Buffer.from(rel, "utf8");

      const localHdr = Buffer.alloc(30);
      localHdr.writeUInt32LE(0x04034b50, 0); // local file header sig
      localHdr.writeUInt16LE(20, 4); // version needed
      localHdr.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
      localHdr.writeUInt16LE(method, 8);
      localHdr.writeUInt16LE(0, 10); // mod time
      localHdr.writeUInt16LE(0x5421, 12); // fixed mod date (deterministic)
      localHdr.writeUInt32LE(crc, 14);
      localHdr.writeUInt32LE(payload.length, 18);
      localHdr.writeUInt32LE(raw.length, 22);
      localHdr.writeUInt16LE(nameBuf.length, 26);
      localHdr.writeUInt16LE(0, 28);

      fs.writeSync(fd, localHdr);
      fs.writeSync(fd, nameBuf);
      fs.writeSync(fd, payload);

      const cdHdr = Buffer.alloc(46);
      cdHdr.writeUInt32LE(0x02014b50, 0);
      cdHdr.writeUInt16LE(20, 4);
      cdHdr.writeUInt16LE(20, 6);
      cdHdr.writeUInt16LE(0x0800, 8);
      cdHdr.writeUInt16LE(method, 10);
      cdHdr.writeUInt16LE(0, 12);
      cdHdr.writeUInt16LE(0x5421, 14);
      cdHdr.writeUInt32LE(crc, 16);
      cdHdr.writeUInt32LE(payload.length, 20);
      cdHdr.writeUInt32LE(raw.length, 24);
      cdHdr.writeUInt16LE(nameBuf.length, 28);
      cdHdr.writeUInt16LE(0, 30);
      cdHdr.writeUInt16LE(0, 32);
      cdHdr.writeUInt16LE(0, 34);
      cdHdr.writeUInt16LE(0, 36);
      cdHdr.writeUInt32LE(0, 38);
      cdHdr.writeUInt32LE(offset, 42);
      central.push(cdHdr, nameBuf);

      offset += localHdr.length + nameBuf.length + payload.length;
    }

    const cdOffset = offset;
    let cdSize = 0;
    for (const chunk of central) {
      fs.writeSync(fd, chunk);
      cdSize += chunk.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    eocd.writeUInt16LE(0, 20);
    fs.writeSync(fd, eocd);
  } finally {
    fs.closeSync(fd);
  }

  return { fileCount: files.length, uncompressedBytes: uncompressedTotal };
}

// ===== 主流程 =====
const uiDistSrc = path.join(repoRoot, "packages/ui/dist");
if (!fs.existsSync(path.join(uiDistSrc, "index.html"))) {
  console.error(`[android-bundle] ❌ 缺少前端构建产物 ${uiDistSrc}/index.html，请先运行 pnpm build`);
  process.exit(1);
}
if (!fs.existsSync(path.join(repoRoot, "packages/engine/dist/bin/serve.js"))) {
  console.error("[android-bundle] ❌ 缺少引擎构建产物 packages/engine/dist/bin/serve.js，请先运行 pnpm build");
  process.exit(1);
}

const tmpStaging = `${staging}.tmp`;
fs.rmSync(tmpStaging, { recursive: true, force: true });
const deployCmd = `pnpm -C "${repoRoot}" --filter=@mcbot/engine deploy --prod --legacy --config.node-linker=hoisted "${tmpStaging}"`;
log("pnpm deploy（node-linker=hoisted）…");
try {
  execSync(deployCmd, { stdio: "inherit" });
} catch (e) {
  fs.rmSync(tmpStaging, { recursive: true, force: true });
  console.error(`[android-bundle] ❌ pnpm deploy 失败: ${e.message}`);
  process.exit(1);
}
fs.rmSync(staging, { recursive: true, force: true });
fs.renameSync(tmpStaging, staging);

// 1. 移除开发态 .env
for (const f of [".env", ".env.local", ".env.development", ".env.production"]) {
  fs.rmSync(path.join(staging, f), { force: true });
}

// 2. 移除 bedrock 版本数据（保留 bedrock/common）
const mdDir = pkgDir(staging, "minecraft-data");
const dataDir = mdDir && path.join(mdDir, "minecraft-data", "data");
if (dataDir && fs.existsSync(path.join(dataDir, "bedrock"))) {
  for (const d of fs.readdirSync(path.join(dataDir, "bedrock"))) {
    if (d !== "common") fs.rmSync(path.join(dataDir, "bedrock", d), { recursive: true, force: true });
  }
  log("已删 bedrock 各版本数据（保留 common）");
}

// 3. 依赖裁剪：无论 slim 还是 full，Node 服务端都用不到 canvas/three/three.meshline/@tweenjs（浏览器端已有预编译 bundle）
const alwaysDrop = ["canvas", "three", "three.meshline", "@tweenjs"];
const heavy = variant === "slim" ? ["prismarine-viewer", ...alwaysDrop] : alwaysDrop;
const pnpmDir = path.join(staging, "node_modules", ".pnpm");
for (const h of heavy) {
  fs.rmSync(path.join(staging, "node_modules", h), { recursive: true, force: true });
  if (fs.existsSync(pnpmDir)) {
    for (const name of fs.readdirSync(pnpmDir)) {
      if (heavy.some((x) => name.startsWith(`${x}@`) || name.startsWith(`${x.replace("/", "+")}@`))) {
        fs.rmSync(path.join(pnpmDir, name), { recursive: true, force: true });
      }
    }
  }
}
if (variant === "slim") {
  log("slim 模式：已移除 prismarine-viewer / canvas / three（云手机纯挂机精简版）");
} else {
  log("full 模式：保留 prismarine-viewer 3D 视角服务，已移除服务端无用的 canvas / three");
  const pvDir = pkgDir(staging, "prismarine-viewer");
  if (pvDir) {
    // 3.1 清理 prismarine-viewer 非运行时目录（examples/test/viewer 前端源码，仅保留服务端 worldView.js + simpleUtils.js）
    for (const rmName of [".github", "examples", "test", "webpack.config.js", "jest.config.js", "jest-puppeteer.config.js"]) {
      fs.rmSync(path.join(pvDir, rmName), { recursive: true, force: true });
    }
    const viewerSrcDir = path.join(pvDir, "viewer");
    if (fs.existsSync(viewerSrcDir)) {
      for (const e of fs.readdirSync(viewerSrcDir)) {
        if (e !== "lib") fs.rmSync(path.join(viewerSrcDir, e), { recursive: true, force: true });
      }
      const viewerLibDir = path.join(viewerSrcDir, "lib");
      if (fs.existsSync(viewerLibDir)) {
        const keepLib = new Set(["worldView.js", "simpleUtils.js"]);
        for (const e of fs.readdirSync(viewerLibDir)) {
          if (!keepLib.has(e)) fs.rmSync(path.join(viewerLibDir, e), { recursive: true, force: true });
        }
      }
    }

    // 3.2 预修补 public/worker.js（1.18+ 负 Y 渲染修复）并禁用 lib/mineflayer.js 运行时 60MB 内存驻留缓存：
    //     手机端 V8 堆受限，运行时 readFileSync 60MB 字符串替换会产生 ~180MB 峰值堆分配易 OOM；
    //     改为打包期落盘预修补，运行时直接由 express.static 流式发送，内存占用 < 2MB！
    const workerJsPath = path.join(pvDir, "public", "worker.js");
    if (fs.existsSync(workerJsPath)) {
      let wSrc = fs.readFileSync(workerJsPath, "utf8");
      const reps = [
        [".position.y<0)continue", ".position.y<-1e9)continue"],
        ["i.sections[Math.floor(a/16)]", "i.sections[Math.floor((a-(i.minY||0))/16)]"],
        ["l.sections[Math.floor(n/16)]", "l.sections[Math.floor((n-(l.minY||0))/16)]"],
      ];
      let changed = 0;
      for (const [from, to] of reps) {
        if (wSrc.includes(from)) {
          wSrc = wSrc.split(from).join(to);
          changed++;
        }
      }
      fs.writeFileSync(workerJsPath, wSrc, "utf8");
      const mfViewerPath = path.join(pvDir, "lib", "mineflayer.js");
      if (fs.existsSync(mfViewerPath)) {
        const mfSrc = fs.readFileSync(mfViewerPath, "utf8");
        const startMark = "  let workerJsFixed = null";
        const endMark = "  const { setupRoutes } = require('./common')";
        const sIdx = mfSrc.indexOf(startMark);
        const eIdx = mfSrc.indexOf(endMark);
        if (sIdx >= 0 && eIdx > sIdx) {
          const patchedMf =
            mfSrc.slice(0, sIdx) +
            "  // [android-full] worker.js 已在打包期预修补负 Y 渲染，直接交由 express.static 流式发送，避免手机端 60MB 常驻堆内存\n" +
            mfSrc.slice(eIdx);
          fs.writeFileSync(mfViewerPath, patchedMf, "utf8");
        }
      }
      log(`已预修补 public/worker.js（${changed} 处）并启用低内存流式发送`);
    }

    // 3.3 材质智能裁剪（兼顾全版本 3D 视角 + 背包贴图与手机安装/解压速度）：
    //     - blocksStates/<ver>.json 与 textures/<ver>.png（3D 世界渲染必需图集）：保留 7 个主流版本，其余由 assetVersionFallback 就近回退
    //     - textures/<ver>/entity（3D 生物/玩家模型）与 blocks/items（背包图标）：保留代表版本（含 index.js 全局兜底 1.16.4），大幅减少零散小文件
    const keepWorld = new Set(
      (process.env.ENGINE_VIEWER_VERSIONS || "1.8.8,1.12.2,1.16.4,1.18.1,1.19,1.20.1,1.21.4")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const keepIconAndEntityVers = new Set(["1.12.2", "1.16.4", "1.20.1", "1.21.4"]);
    const keepTexSubs = new Set(["blocks", "items", "entity"]);
    const pub = path.join(pvDir, "public");
    if (fs.existsSync(pub)) {
      const isVer = (v) => /^\d+\.\d+/.test(v);
      for (const sub of ["blocksStates", "textures"]) {
        const dir = path.join(pub, sub);
        if (!fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir)) {
          const v = f.replace(/\.(json|png)$/, "");
          const fp = path.join(dir, f);
          const isDir = fs.statSync(fp).isDirectory();
          if (sub === "blocksStates") {
            if (isVer(v) && !keepWorld.has(v)) fs.rmSync(fp, { recursive: true, force: true });
            continue;
          }
          if (!isDir) {
            if (isVer(v) && !keepWorld.has(v)) fs.rmSync(fp, { force: true });
          } else if (isVer(v)) {
            if (!keepIconAndEntityVers.has(v)) {
              fs.rmSync(fp, { recursive: true, force: true });
            } else {
              for (const child of fs.readdirSync(fp)) {
                if (!keepTexSubs.has(child)) fs.rmSync(path.join(fp, child), { recursive: true, force: true });
              }
            }
          }
        }
      }
      log(
        `已裁剪 3D 视角材质（图集保留 ${[...keepWorld].join("/")}；图标与实体保留 ${[...keepIconAndEntityVers].join("/")}）`,
      );
    }
  }
}

// 4. 裁剪开发态文件（src/test/@types/.d.ts/.map）
for (const p of [
  path.join(staging, "src"),
  path.join(staging, "test"),
  path.join(staging, "tsconfig.json"),
  path.join(staging, "node_modules", "@types"),
  path.join(staging, "node_modules", "@mcbot", "protocol", "src"),
  path.join(staging, "node_modules", "@mcbot", "protocol", "tsconfig.json"),
  path.join(staging, "node_modules", "@mcbot", "protocol", "tsup.config.ts"),
]) {
  fs.rmSync(p, { recursive: true, force: true });
}
const isDevArtifact = (name) =>
  name.endsWith(".d.ts") ||
  name.endsWith(".d.ts.map") ||
  name.endsWith(".js.map") ||
  name.endsWith(".cjs.map") ||
  name.endsWith(".mjs.map");
let trimmed = 0;
const walkTrim = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const fp = path.join(dir, e.name);
    if (e.isDirectory()) walkTrim(fp);
    else if (isDevArtifact(e.name)) {
      fs.rmSync(fp, { force: true });
      trimmed++;
    }
  }
};
walkTrim(path.join(staging, "node_modules"));
log(`已裁剪开发态产物（${trimmed} 个 .d.ts/.map）`);

// 4.5 移除所有 .bin 目录（Linux 下 pnpm 会在 node_modules/.bin 建符号链接，Android 运行时用不到 CLI shim）
// 并把极少数残余符号链接解引用为真实文件/目录，确保跨 Windows/Linux 构建均为 0 符号链接。
const stripBinsAndDereference = (rootDir) => {
  if (!fs.existsSync(rootDir)) return;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.name === ".bin") {
        fs.rmSync(fp, { recursive: true, force: true });
        continue;
      }
      if (e.isSymbolicLink()) {
        try {
          const target = fs.realpathSync(fp);
          const st = fs.statSync(target);
          fs.rmSync(fp, { recursive: true, force: true });
          if (st.isDirectory()) {
            fs.cpSync(target, fp, { recursive: true, dereference: true });
          } else {
            fs.copyFileSync(target, fp);
          }
        } catch {
          // 悬空符号链接直接移除
          fs.rmSync(fp, { recursive: true, force: true });
        }
      } else if (e.isDirectory()) {
        walk(fp);
      }
    }
  };
  walk(rootDir);
};
stripBinsAndDereference(path.join(staging, "node_modules"));

// 4.6 修补 nodejs-mobile (--without-intl / v8_enable_i18n_support=0) 不兼容的 Unicode 属性正则：
// express@5 -> path-to-regexp@8 顶层使用了 \p{ID_Start} / \p{ID_Continue}，
// 在无 ICU 的 libnode.so 上 require("express") 会直接抛 SyntaxError 导致引擎启动即崩溃。
const patchPathToRegexpForNoIntl = (rootDir) => {
  const candidates = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "path-to-regexp") {
          const f = path.join(fp, "dist", "index.js");
          if (fs.existsSync(f)) candidates.push(f);
        } else if (e.name !== "public") {
          walk(fp);
        }
      }
    }
  };
  walk(rootDir);
  let patched = 0;
  for (const file of candidates) {
    const src = fs.readFileSync(file, "utf8");
    const next = src
      .replace(
        "const ID_START = /^[$_\\p{ID_Start}]$/u;",
        "const ID_START = /^[$_A-Za-z\\u00C0-\\u024F\\u3400-\\u9FFF]$/;",
      )
      .replace(
        "const ID_CONTINUE = /^[$\\u200c\\u200d\\p{ID_Continue}]$/u;",
        "const ID_CONTINUE = /^[$\\u200c\\u200d_A-Za-z0-9\\u00C0-\\u024F\\u3400-\\u9FFF]$/;",
      )
      .replace(
        "const ID = /^[$_\\p{ID_Start}][$\\u200c\\u200d\\p{ID_Continue}]*$/u;",
        "const ID = /^[$_A-Za-z\\u00C0-\\u024F\\u3400-\\u9FFF][$\\u200c\\u200d_A-Za-z0-9\\u00C0-\\u024F\\u3400-\\u9FFF]*$/;",
      );
    if (next !== src) {
      fs.writeFileSync(file, next, "utf8");
      patched++;
    }
  }
  log(`已修补 path-to-regexp（无 ICU 兼容，${patched} 处）`);
};
patchPathToRegexpForNoIntl(path.join(staging, "node_modules"));

// 5. 拷入 Web UI 静态资源 -> ui-dist/
copyDirSync(uiDistSrc, path.join(staging, "ui-dist"));
log("已打入 Web UI -> ui-dist/");

// 6. 自检：0 符号链接 + 关键文件存在 + 无 \p{}/\P{} 正则（nodejs-mobile 无 ICU 必崩门禁）
const links = countSymlinks(path.join(staging, "node_modules"));
if (links !== 0) {
  console.error(`[android-bundle] ❌ 符号链接校验失败（links=${links}）`);
  process.exit(1);
}
for (const req of ["dist/bin/serve.js", "ui-dist/index.html"]) {
  if (!fs.existsSync(path.join(staging, req))) {
    console.error(`[android-bundle] ❌ 缺少关键文件: ${req}`);
    process.exit(1);
  }
}
if (variant === "full") {
  const pvEntry = pkgDir(staging, "prismarine-viewer");
  if (!pvEntry || !fs.existsSync(path.join(pvEntry, "lib/mineflayer.js")) || !fs.existsSync(path.join(pvEntry, "public/worker.js"))) {
    console.error("[android-bundle:full] ❌ 缺少 prismarine-viewer 3D 视角核心文件");
    process.exit(1);
  }
}
const pvPublicAbs = (() => {
  const d = pkgDir(staging, "prismarine-viewer");
  return d ? path.join(d, "public") : "";
})();
const findUnicodePropEscapes = (rootDir) => {
  const hits = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    // prismarine-viewer/public/{index,worker}.js 跑在浏览器 Chromium WebView（支持 ICU），不跑在 Node 内核
    if (pvPublicAbs && dir === pvPublicAbs) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(fp);
      } else if (e.isFile() && /\.(?:js|cjs|mjs)$/.test(e.name)) {
        const text = fs.readFileSync(fp, "utf8");
        if (/\\[pP]\{[A-Za-z0-9_=:-]+\}/.test(text)) {
          hits.push(path.relative(staging, fp));
        }
      }
    }
  };
  walk(rootDir);
  return hits;
};
const intlHits = [
  ...findUnicodePropEscapes(path.join(staging, "dist")),
  ...findUnicodePropEscapes(path.join(staging, "node_modules")),
];
if (intlHits.length > 0) {
  console.error(
    `[android-bundle] ❌ 检测到 nodejs-mobile(--without-intl) 不支持的 \\p{}/\\P{} 正则：\n  - ${intlHits.join("\n  - ")}`,
  );
  process.exit(1);
}

// 7. 压缩为 assets/engine-bundle.zip + 写元信息
log("正在压缩 engine-bundle.zip …");
const { fileCount, uncompressedBytes } = createZipFromDir(staging, outZip);
const zipBytes = fs.statSync(outZip).size;
const sha256 = crypto.createHash("sha256").update(fs.readFileSync(outZip)).digest("hex");
const enginePkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "packages/engine/package.json"), "utf8"));
const meta = {
  version: enginePkg.version,
  variant,
  sha256,
  fileCount,
  uncompressedMB: Number((uncompressedBytes / 1048576).toFixed(2)),
  zipMB: Number((zipBytes / 1048576).toFixed(2)),
};
fs.writeFileSync(outMeta, `${JSON.stringify(meta, null, 2)}\n`);

// 清理 staging，避免占磁盘
fs.rmSync(staging, { recursive: true, force: true });
log(
  `完成：${fileCount} 个文件，原始 ${meta.uncompressedMB} MB -> engine-bundle.zip ${meta.zipMB} MB (sha256:${sha256.slice(0, 12)})`,
);
