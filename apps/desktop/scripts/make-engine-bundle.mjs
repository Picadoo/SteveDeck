// 生成自包含引擎包：pnpm deploy（hoisted 扁平依赖）→ 删 bedrock 版本数据 → 精简版去掉 3D 视角 → 带 node.exe
// 用法: node make-engine-bundle.mjs <slim|full>
//
// 关键：用 node-linker=hoisted 让 node_modules 扁平、无符号链接。
// 否则 pnpm 默认的 .pnpm 符号链接/Junction 结构在被 Tauri 复制进资源时会全部断链（Cannot find module）。
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "../../.."); // mc-bot-player 根
const out = path.join(root, "apps/desktop/engine-bundle");
const variant = (process.argv[2] || "slim").toLowerCase();
const preview = process.argv.includes("--preview");
if (preview && (process.platform !== "win32" || process.arch !== "x64")) {
  throw new Error("预览版原生扩展仅支持 Windows x64 打包");
}

// variant 必须显式合法，拼错（如 "fll"）不能静默当成"不裁剪"而产出超大/错误包
const VARIANTS = ["slim", "full"];
if (!VARIANTS.includes(variant)) {
  console.error(
    `[engine-bundle] 非法 variant "${process.argv[2] ?? ""}"，只允许 ${VARIANTS.join(" | ")}。用法: node make-engine-bundle.mjs <slim|full>`,
  );
  process.exit(1);
}

const log = (m) => console.log(`[engine-bundle:${variant}] ${m}`);
const dirSizeMB = (p) => {
  let s = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) walk(fp);
      else
        try {
          s += fs.statSync(fp).size;
        } catch {}
    }
  };
  try {
    walk(p);
  } catch {}
  return Math.round(s / 1024 / 1024);
};

// 解析包真实目录：优先扁平布局 node_modules/<name>（hoisted），回退 pnpm 的 .pnpm 虚拟store
const pkgDir = (name) => {
  const flat = path.join(out, "node_modules", name);
  if (fs.existsSync(path.join(flat, "package.json"))) return flat;
  const pnpmDir = path.join(out, "node_modules", ".pnpm");
  if (fs.existsSync(pnpmDir)) {
    const hit = fs.readdirSync(pnpmDir).find((n) => n.startsWith(`${name}@`));
    if (hit) {
      const p = path.join(pnpmDir, hit, "node_modules", name);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
};

// 递归统计 node_modules 内符号链接数（含 @scope/* 等子目录，应为 0，否则复制进资源会断链）
const countSymlinks = () => {
  const nm = path.join(out, "node_modules");
  if (!fs.existsSync(nm)) return -1;
  let total = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isSymbolicLink()) total++;
      else if (e.isDirectory()) walk(fp);
    }
  };
  walk(nm);
  return total;
};

// 1. deploy（hoisted：扁平、无符号链接的生产依赖）
//    先 deploy 到临时目录、全部成功后再替换正式目录：deploy 失败时旧好包不会被毁（既无新包也无旧包的窘境）。
const tmpOut = `${out}.tmp`;
log("清理临时目录");
fs.rmSync(tmpOut, { recursive: true, force: true });
const deployCmd = `pnpm -C "${root}" --filter=@mcbot/engine deploy --prod --legacy --config.node-linker=hoisted "${tmpOut}"`;
log("pnpm deploy（node-linker=hoisted）…");
try {
  execSync(deployCmd, { stdio: "inherit" });
} catch (e) {
  fs.rmSync(tmpOut, { recursive: true, force: true }); // 半成品临时目录清掉，旧 out 原样保留
  console.error(`[engine-bundle:${variant}] ❌ pnpm deploy 失败：${e.message}`);
  console.error(`  执行的命令：${deployCmd}`);
  console.error(
    "  排查：确认已 pnpm install；@mcbot/engine 是否存在且已构建（dist/bin/serve.js）；pnpm 版本是否支持 deploy --legacy。旧 engine-bundle 未改动。",
  );
  process.exit(1);
}
// deploy 成功，原子替换：删旧 out → 把临时目录改名为 out。后续步骤继续在 out 上裁剪。
log("替换旧包");
fs.rmSync(out, { recursive: true, force: true });
fs.renameSync(tmpOut, out);

// 1.5 安全：剥掉 deploy 带进来的开发态 .env（可能含测试令牌 / 指向 .test-data / ENGINE_ALLOW_JS=1 开 JS RCE）。
//     发版包绝不自带任何凭据/开关——运行时令牌、端口、数据目录全由 Tauri 经环境变量注入。
for (const f of [".env", ".env.local", ".env.development", ".env.production"]) {
  const p = path.join(out, f);
  if (fs.existsSync(p)) {
    fs.rmSync(p, { force: true });
    log(`已移除开发态 ${f}（凭据/开关不进发版包）`);
  }
}

// 2. 删 bedrock 各版本数据（纯 Java 版用不到；保留 bedrock/common，minecraft-data 加载需要）
const mdDir = pkgDir("minecraft-data");
const dataDir = mdDir && path.join(mdDir, "minecraft-data", "data");
if (dataDir && fs.existsSync(path.join(dataDir, "bedrock"))) {
  for (const d of fs.readdirSync(path.join(dataDir, "bedrock"))) {
    if (d !== "common") fs.rmSync(path.join(dataDir, "bedrock", d), { recursive: true, force: true });
  }
  log("已删 bedrock 各版本数据（保留 common）");
}

// 3. 视角与贴图资产：3D 视角已改为自研极致轻量二进制流（无 prismarine-viewer/canvas/three）；
//    slim 模式额外裁掉背包图标小图（约 700KB），full 模式完整保留 1.12.2 & 1.16.4 图标资产。
if (variant === "slim") {
  fs.rmSync(path.join(out, "assets", "textures"), { recursive: true, force: true });
  log("精简版：已移除背包图标贴图目录（仍保留自研轻量 3D 视角流）");
} else {
  const texDir = path.join(out, "assets", "textures");
  if (fs.existsSync(texDir)) {
    log(`完整版：内置轻量贴图资产 ${dirSizeMB(texDir)} MB（已彻底移除 prismarine-viewer）`);
  }
}

// 3.8 裁剪非运行时文件（源码/测试/TS 类型定义/sourcemap），减少安装包文件数与解压时间
{
  const trimPaths = [
    path.join(out, "src"),
    path.join(out, "test"),
    path.join(out, "native"),
    path.join(out, "tsconfig.json"),
    path.join(out, "node_modules", "@types"),
    path.join(out, "node_modules", "@mcbot", "protocol", "src"),
    path.join(out, "node_modules", "@mcbot", "protocol", "tsconfig.json"),
    path.join(out, "node_modules", "@mcbot", "protocol", "tsup.config.ts"),
  ];
  for (const p of trimPaths) fs.rmSync(p, { recursive: true, force: true });

  const nm = path.join(out, "node_modules");
  const isDevArtifact = (name) =>
    name.endsWith(".d.ts") ||
    name.endsWith(".d.ts.map") ||
    name.endsWith(".js.map") ||
    name.endsWith(".cjs.map") ||
    name.endsWith(".mjs.map");
  let trimmedFiles = 0;
  const walkTrim = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) walkTrim(fp);
      else if (isDevArtifact(e.name)) {
        fs.rmSync(fp, { force: true });
        trimmedFiles++;
      }
    }
  };
  if (fs.existsSync(nm)) walkTrim(nm);
  log(`已裁剪开发态产物（src/test/@types + ${trimmedFiles} 个 .d.ts/.map）`);
}

// 4. 带上独立命名的 Node 运行时（stevedeck-engine.exe）：
//    用专属进程名而非 node.exe，任务管理器可辨识，且 NSIS 覆盖更新/卸载时能精准结束而不误杀系统 node.exe。
const nodeExe = process.execPath;
const engineBinName = preview ? "stevedeck-preview-engine.exe" :
  process.platform === "win32" ? "stevedeck-engine.exe" : "stevedeck-engine";
fs.copyFileSync(nodeExe, path.join(out, engineBinName));
log(`已复制运行时: ${path.basename(nodeExe)} -> ${engineBinName}`);

if (preview) {
  const nativeDir = "native/block-scan";
  const source = path.join(root, "packages/engine", nativeDir);
  const destination = path.join(out, nativeDir);
  execFileSync("cargo", ["build", "--release", "--locked", "--offline", "--features", "preview", "--target-dir", "target/preview"], {
    cwd: source, stdio: "inherit",
  });
  fs.mkdirSync(destination, { recursive: true });
  fs.copyFileSync(path.join(source, "target/preview/release/stevedeck_block_scan.dll"), path.join(destination, "win32-x64.node"));
  execFileSync(path.join(out, engineBinName), [path.join(root, "packages/engine/test/previewRuntime.cjs")], {
    cwd: out,
    env: { ...process.env, PATH: `${process.env.SystemRoot}\\System32`, STEVEDECK_VIEWER_PACK: "rust", STEVEDECK_BLOCK_SCAN: "rust" },
    stdio: "inherit",
  });
}

// 5. 自检：node_modules 内不能有符号链接（否则复制进 Tauri 资源必断链）
const links = countSymlinks();
if (links < 0) {
  // -1 = node_modules 根本不存在 = 部署失败/空包。必须当硬错误，绝不能走"自检通过"分支。
  console.error(
    `[engine-bundle:${variant}] ❌ 致命：${path.join(out, "node_modules")} 不存在，deploy 未产出依赖，残缺包不可用。`,
  );
  process.exit(1);
}
if (links > 0) {
  console.error(
    `[engine-bundle:${variant}] ❌ 致命：node_modules 内仍有 ${links} 个符号链接，复制进安装包会断链！请检查 node-linker 配置。`,
  );
  process.exit(1);
}
log("自检通过：node_modules 0 符号链接（复制安全）");

// 6. 断言关键产物存在：缺任一项都会在运行时变成 "Cannot find module"，必须在构建期就硬失败而非静默放行。
const nodeModulesEmpty = (() => {
  try {
    return fs.readdirSync(path.join(out, "node_modules")).length === 0;
  } catch {
    return true;
  }
})();
const required = [
  // stevedeck-engine.exe：locate_engine_bundle 也靠它定位包
  { p: path.join(out, engineBinName), label: `${engineBinName} 运行时` },
  // Rust 侧 lib.rs 实际执行的入口（stevedeck-engine.exe dist/bin/serve.js）
  { p: path.join(out, "dist", "bin", "serve.js"), label: "引擎入口 dist/bin/serve.js" },
];
const missing = required.filter((r) => !fs.existsSync(r.p)).map((r) => `${r.label}（${r.p}）`);
if (nodeModulesEmpty) missing.push(`非空 node_modules（${path.join(out, "node_modules")}）`);
if (missing.length) {
  console.error(`[engine-bundle:${variant}] ❌ 关键产物缺失，包残缺，构建失败：`);
  for (const m of missing) console.error(`  - ${m}`);
  process.exit(1);
}
log(`产物校验通过：${engineBinName} / dist/bin/serve.js / node_modules 均存在`);

log(`完成，体积 ${dirSizeMB(out)} MB  ->  ${out}`);
