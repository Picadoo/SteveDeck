// 规则包持久化仓库（内存缓存 + data/rule_packs.json + data/rule-packs/*.json 热扫描）：
// · UI 导入/编辑存入 data/rule_packs.json（source='ui'，同 id 优先）；
// · 运维/玩家直接丢进 data/rule-packs/<id>.json 的文件也会被热加载（source='file'）；
// · 绑定解析供 BotManager.buildSummary、message_monitor、dragoncore/profiles 零 I/O 读取。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { matchRulePackHost, validateRulePack } = require("./schema");

function computePackRev(pack) {
  return crypto.createHash("sha1").update(JSON.stringify(pack)).digest("hex").slice(0, 12);
}

const logger = require("../utils/logger");

function loadStorageModule() {
  try {
    return require("../storage");
  } catch (_) {
    return null;
  }
}

function resolveDataDir() {
  const dir = process.env.MCBOT_DATA_DIR || path.resolve(process.cwd(), "data");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJsonFileFallback(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    return raw.trim() ? JSON.parse(raw) : fallback;
  } catch (e) {
    logger.warn(`[rulePacks] 读取失败 ${file}: ${e.message}`);
    return fallback;
  }
}

function writeJsonAtomicFallback(file, data, keepBak = true) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  if (keepBak && fs.existsSync(file)) {
    try {
      JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      fs.copyFileSync(file, `${file}.bak`);
    } catch (_) { /* 保留旧好备份 */ }
  }
  fs.renameSync(tmp, file);
}

// cache: Map<id, { pack, source: 'ui' | 'file' }>
let cache = null;
let cacheDataDir = null;

function ensureCache() {
  const currentDir = resolveDataDir();
  if (cache && cacheDataDir === currentDir) return cache;
  const next = new Map();

  // 1. 先加载目录丢入的 data/rule-packs/*.json（按文件名排序）
  const dropDir = path.join(currentDir, "rule-packs");
  if (fs.existsSync(dropDir)) {
    try {
      const files = fs.readdirSync(dropDir).filter((f) => f.endsWith(".json")).sort();
      for (const f of files) {
        const full = path.join(dropDir, f);
        try {
          const parsed = JSON.parse(fs.readFileSync(full, "utf8").replace(/^\uFEFF/, ""));
          const v = validateRulePack(parsed);
          if (v.ok) next.set(v.pack.id, { pack: v.pack, rev: computePackRev(v.pack), source: "file", filePath: full });
          else logger.warn(`[rulePacks] 跳过无效规则包文件 ${f}: ${v.error}`);
        } catch (e) {
          logger.warn(`[rulePacks] 读取规则包文件 ${f} 失败: ${e.message}`);
        }
      }
    } catch (e) {
      logger.warn(`[rulePacks] 扫描目录失败: ${e.message}`);
    }
  }

  // 2. 加载 UI 管理的 data/rule_packs.json（覆盖同 id 文件）
  const storage = loadStorageModule();
  const uiMap = storage?.loadRulePacks
    ? storage.loadRulePacks()
    : readJsonFileFallback(path.join(currentDir, "rule_packs.json"), {});
  if (uiMap && typeof uiMap === "object" && !Array.isArray(uiMap)) {
    for (const rawPack of Object.values(uiMap)) {
      const v = validateRulePack(rawPack);
      if (v.ok) next.set(v.pack.id, { pack: v.pack, rev: computePackRev(v.pack), source: "ui" });
      else logger.warn(`[rulePacks] 忽略无效存储规则包: ${v.error}`);
    }
  }

  cache = next;
  cacheDataDir = currentDir;
  return cache;
}

function summarizeRulePack(entryOrPack, sourceOverride) {
  const pack = entryOrPack?.pack ? entryOrPack.pack : entryOrPack;
  const source = sourceOverride || entryOrPack?.source || "ui";
  const rev = entryOrPack?.rev || computePackRev(pack);
  const priceCount =
    Object.keys(pack.pricing?.prices || {}).length + (pack.pricing?.regexPrices?.length || 0);
  return {
    id: pack.id,
    rev,
    name: pack.name,
    description: pack.description,
    author: pack.author,
    matchHost: pack.matchHost || [],
    source,
    counts: {
      monitorRules: pack.monitorRules?.length || 0,
      classify: pack.classify?.length || 0,
      prices: priceCount,
      logViews: pack.logViews?.length || 0,
      reactions: pack.reactions?.length || 0,
      scripts: pack.scripts?.length || 0,
      quickActions: pack.quickActions?.length || 0,
      hasModMenu: !!(pack.modMenu && pack.modMenu.enabled !== false),
    },
  };
}

function reloadRulePacks() {
  cache = null;
  ensureCache();
  return listRulePacks();
}

function listRulePacks() {
  return [...ensureCache().values()].map((e) => summarizeRulePack(e));
}

function getAllRulePacks() {
  return [...ensureCache().values()].map((e) => e.pack);
}

function getRulePack(id) {
  const entry = ensureCache().get(String(id || ""));
  return entry ? entry.pack : null;
}

function getRulePackRev(id) {
  const entry = ensureCache().get(String(id || ""));
  return entry ? entry.rev || computePackRev(entry.pack) : "";
}

function persistUiMapFromCache(map) {
  const uiObj = Object.create(null);
  for (const [id, entry] of map.entries()) {
    if (entry.source === "ui" && id && id !== "__proto__" && id !== "constructor" && id !== "prototype") {
      uiObj[id] = entry.pack;
    }
  }
  const storage = loadStorageModule();
  if (storage?.saveRulePacks) storage.saveRulePacks(uiObj);
  else writeJsonAtomicFallback(path.join(resolveDataDir(), "rule_packs.json"), uiObj, true);
}

function saveRulePack(raw) {
  const v = validateRulePack(raw);
  if (!v.ok) throw new Error(v.error);
  const map = ensureCache();
  const rev = computePackRev(v.pack);
  map.set(v.pack.id, { pack: v.pack, rev, source: "ui" });
  persistUiMapFromCache(map);
  return summarizeRulePack({ pack: v.pack, rev, source: "ui" });
}

function deleteRulePack(id) {
  const key = String(id || "").trim();
  const map = ensureCache();
  const existing = map.get(key);
  if (!existing) return false;
  if (existing.source === "ui") {
    map.delete(key);
    persistUiMapFromCache(map);
    // 重新扫描：若磁盘 data/rule-packs/ 有同 id 文件则会露出来，否则彻底消失
    cache = null;
    ensureCache();
    return true;
  }
  // 磁盘落盘文件：按扫描记录的路径删除
  const dropFile = existing.filePath || path.join(resolveDataDir(), "rule-packs", `${key}.json`);
  if (fs.existsSync(dropFile)) {
    fs.unlinkSync(dropFile);
    cache = null;
    ensureCache();
    return true;
  }
  return false;
}

function resolveRulePacksForBot(config) {
  const map = ensureCache();
  if (map.size === 0 || !config) return [];
  const enabledIds = new Set(Array.isArray(config.settings?.rulePackIds) ? config.settings.rulePackIds : []);
  const disabledIds = new Set(Array.isArray(config.settings?.disabledRulePackIds) ? config.settings.disabledRulePackIds : []);
  const host = config.host || "";
  const port = Number(config.port) || 25565;
  const active = [];
  for (const { pack } of map.values()) {
    if (disabledIds.has(pack.id)) continue;
    if (enabledIds.has(pack.id) || matchRulePackHost(pack.matchHost, host, port)) {
      active.push(pack);
    }
  }
  return active;
}

function loadBotRulePackStats(botId) {
  const storage = loadStorageModule();
  if (storage?.loadRulePackStats) return storage.loadRulePackStats(botId);
  const safeId = String(botId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return readJsonFileFallback(path.join(resolveDataDir(), `rulepack-stats-${safeId}.json`), null);
}

function saveBotRulePackStats(botId, data) {
  const storage = loadStorageModule();
  if (storage?.saveRulePackStats) return storage.saveRulePackStats(botId, data);
  const safeId = String(botId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  try {
    writeJsonAtomicFallback(path.join(resolveDataDir(), `rulepack-stats-${safeId}.json`), data, false);
  } catch (_) { /* ignore */ }
}

module.exports = {
  reloadRulePacks,
  listRulePacks,
  getAllRulePacks,
  getRulePack,
  getRulePackRev,
  saveRulePack,
  deleteRulePack,
  summarizeRulePack,
  resolveRulePacksForBot,
  loadBotRulePackStats,
  saveBotRulePackStats,
};
