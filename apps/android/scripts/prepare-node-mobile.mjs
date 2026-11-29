// 下载并部署 nodejs-mobile Android 预编译运行时（libnode.so + node 头文件）。
// 用法: node scripts/prepare-node-mobile.mjs [--abis=arm64-v8a|arm64-v8a,armeabi-v7a,x86_64|all]
// 环境变量:
//   NODEJS_MOBILE_DIR  若已手动解压 nodejs-mobile-v*-android 目录，直接从此目录复制（跳过联网下载）
//   NODEJS_MOBILE_URL  自定义下载镜像地址
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const mainDir = path.join(appRoot, "app/src/main");
const cacheDir = path.join(appRoot, ".cache");

const NODEJS_MOBILE_VERSION = "v18.20.4";
const DEFAULT_URL = `https://github.com/nodejs-mobile/nodejs-mobile/releases/download/${NODEJS_MOBILE_VERSION}/nodejs-mobile-${NODEJS_MOBILE_VERSION}-android.zip`;
const VALID_ABIS = ["arm64-v8a", "armeabi-v7a", "x86_64"];

const log = (msg) => console.log(`[android-node] ${msg}`);

function parseAbis() {
  const arg = process.argv.find((a) => a.startsWith("--abis="));
  const raw = (arg ? arg.slice(7) : process.env.STEVEDECK_ANDROID_ABIS || "arm64-v8a").trim();
  if (raw === "all") return [...VALID_ABIS];
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!list.length) return ["arm64-v8a"];
  for (const abi of list) {
    if (!VALID_ABIS.includes(abi)) {
      console.error(`[android-node] ❌ 非法 ABI "${abi}"，仅支持：${VALID_ABIS.join(", ")} 或 all`);
      process.exit(1);
    }
  }
  return [...new Set(list)];
}

function downloadFile(url, destPath, redirects = 0) {
  if (redirects > 8) return Promise.reject(new Error("重定向次数过多"));
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { "User-Agent": "SteveDeck-Android-Build/1.0" } },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          downloadFile(next, destPath, redirects + 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} 下载失败: ${url}`));
          return;
        }
        const total = Number(res.headers["content-length"] || 0);
        let received = 0;
        let lastPct = -1;
        const tmpPath = `${destPath}.part`;
        const out = fs.createWriteStream(tmpPath);
        res.on("data", (chunk) => {
          received += chunk.length;
          if (total > 0) {
            const pct = Math.floor((received / total) * 100);
            if (pct >= lastPct + 20) {
              lastPct = pct;
              log(`下载进度 ${pct}% (${(received / 1048576).toFixed(1)}/${(total / 1048576).toFixed(1)} MB)`);
            }
          }
        });
        res.pipe(out);
        out.on("finish", () => {
          out.close(() => {
            fs.renameSync(tmpPath, destPath);
            resolve();
          });
        });
        out.on("error", (err) => {
          try {
            fs.rmSync(tmpPath, { force: true });
          } catch {}
          reject(err);
        });
      },
    );
    req.on("error", reject);
  });
}

function extractZip(zipPath, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === "win32") {
    execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: "inherit" },
    );
  } else {
    execFileSync("unzip", ["-q", "-o", zipPath, "-d", destDir], { stdio: "inherit" });
  }
}

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirSync(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function resolveSourceDir() {
  const envDir = process.env.NODEJS_MOBILE_DIR?.trim();
  if (envDir) {
    if (!fs.existsSync(path.join(envDir, "include/node/node.h"))) {
      console.error(`[android-node] ❌ NODEJS_MOBILE_DIR 无效（缺少 include/node/node.h）: ${envDir}`);
      process.exit(1);
    }
    log(`使用本地 NODEJS_MOBILE_DIR: ${envDir}`);
    return envDir;
  }

  const extractedDir = path.join(cacheDir, `nodejs-mobile-${NODEJS_MOBILE_VERSION}-android`);
  if (fs.existsSync(path.join(extractedDir, "include/node/node.h"))) {
    log(`复用已缓存运行时: ${extractedDir}`);
    return extractedDir;
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const zipPath = path.join(cacheDir, `nodejs-mobile-${NODEJS_MOBILE_VERSION}-android.zip`);
  if (!fs.existsSync(zipPath)) {
    const url = process.env.NODEJS_MOBILE_URL?.trim() || DEFAULT_URL;
    log(`下载 nodejs-mobile ${NODEJS_MOBILE_VERSION}: ${url}`);
    await downloadFile(url, zipPath);
  }
  log(`解压 ${path.basename(zipPath)} …`);
  extractZip(zipPath, extractedDir);
  return extractedDir;
}

async function main() {
  const abis = parseAbis();
  const srcRoot = await resolveSourceDir();

  // 1. 头文件（C++ JNI 编译需要 node.h）
  const incSrc = path.join(srcRoot, "include/node");
  const incDest = path.join(mainDir, "cpp/node-include");
  if (!fs.existsSync(path.join(incDest, "node.h"))) {
    log("复制 node C++ 头文件 -> app/src/main/cpp/node-include");
    fs.rmSync(incDest, { recursive: true, force: true });
    copyDirSync(incSrc, incDest);
  } else {
    log("头文件已就绪（跳过复制）");
  }

  // 2. 清理未请求的 ABI 目录，避免旧 ABI 残留把 APK 撑大
  const jniRoot = path.join(mainDir, "jniLibs");
  fs.mkdirSync(jniRoot, { recursive: true });
  for (const existing of fs.readdirSync(jniRoot)) {
    if (!abis.includes(existing)) {
      fs.rmSync(path.join(jniRoot, existing), { recursive: true, force: true });
      log(`移除未选 ABI: ${existing}`);
    }
  }

  // 3. 复制选定 ABI 的 libnode.so
  for (const abi of abis) {
    const srcSo = path.join(srcRoot, "bin", abi, "libnode.so");
    if (!fs.existsSync(srcSo)) {
      console.error(`[android-node] ❌ 缺少 ${srcSo}`);
      process.exit(1);
    }
    const destDir = path.join(jniRoot, abi);
    fs.mkdirSync(destDir, { recursive: true });
    const destSo = path.join(destDir, "libnode.so");
    const srcStat = fs.statSync(srcSo);
    const needCopy = !fs.existsSync(destSo) || fs.statSync(destSo).size !== srcStat.size;
    if (needCopy) {
      fs.copyFileSync(srcSo, destSo);
      log(`已部署 ${abi}/libnode.so (${(srcStat.size / 1048576).toFixed(1)} MB)`);
    } else {
      log(`${abi}/libnode.so 已就绪（跳过复制）`);
    }
  }

  log(`完成（ABI: ${abis.join(", ")}）`);
}

main().catch((err) => {
  console.error("[android-node] ❌ 失败:", err);
  process.exit(1);
});
