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
  return path.resolve(process.env.MCBOT_DATA_DIR || "data");
}

function readJsonFileFallback(file, fallback, onFailure) {
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    if (raw.trim()) return JSON.parse(raw);
    onFailure?.();
    return fallback;
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    onFailure?.();
    logger.warn(`[rulePacks] 读取失败 ${file}: ${e.message}`);
    return fallback;
  }
}

function writeJsonAtomicFallback(file, data, keepBak = true) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    if (keepBak && fs.existsSync(file)) {
      try {
        JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
        fs.copyFileSync(file, `${file}.bak`);
      } catch (_) { /* 保留旧好备份 */ }
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {}
    throw error;
  }
}

// cache: Map<id, { pack, source: 'ui' | 'file' }>
let cache = null;
let cacheDataDir = null;
let bindings = new WeakMap();
let incompleteFiles = false;
let incompleteUi = false;

function rulePackScanIncomplete() {
  return incompleteFiles || incompleteUi;
}

function publishCache(next, dir) {
  cache = next;
  cacheDataDir = dir;
  bindings = new WeakMap();
  return next;
}

function ensureCache(force = false) {
  const currentDir = resolveDataDir();
  if (!force && cache && cacheDataDir === currentDir) return cache;
  if (!fs.existsSync(currentDir)) fs.mkdirSync(currentDir, { recursive: true });
  const next = new Map();

  // 1. 先加载目录丢入的 data/rule-packs/*.json（按文件名排序）
  const dropDir = path.join(currentDir, "rule-packs");
  let fileError = false;
  try {
    const files = fs.readdirSync(dropDir).filter((f) => f.endsWith(".json")).sort();
    for (const f of files) {
      const full = path.join(dropDir, f);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, "utf8").replace(/^\uFEFF/, ""));
        const v = validateRulePack(parsed);
        if (!v.ok) throw new Error(v.error);
        next.set(v.pack.id, { pack: v.pack, rev: computePackRev(v.pack), source: "file", filePath: full });
      } catch (e) {
        fileError = true;
        logger.warn(`[rulePacks] 读取规则包文件 ${f} 失败: ${e.message}`);
      }
    }
  } catch (e) {
    if (e.code !== "ENOENT") {
      fileError = true;
      logger.warn(`[rulePacks] 扫描目录失败: ${e.message}`);
    }
  }

  // 2. 加载 UI 管理的 data/rule_packs.json（覆盖同 id 文件）
  const storage = loadStorageModule();
  let uiError = false;
  const onFailure = () => { uiError = true; };
  const uiMap = storage?.loadRulePacks
    ? storage.loadRulePacks(onFailure)
    : readJsonFileFallback(path.join(currentDir, "rule_packs.json"), {}, onFailure);
  if (uiMap && typeof uiMap === "object" && !Array.isArray(uiMap)) {
    for (const rawPack of Object.values(uiMap)) {
      const v = validateRulePack(rawPack);
      if (v.ok) next.set(v.pack.id, { pack: v.pack, rev: computePackRev(v.pack), source: "ui" });
      else {
        uiError = true;
        logger.warn(`[rulePacks] 忽略无效存储规则包: ${v.error}`);
      }
    }
  } else uiError = true;

  incompleteFiles = fileError;
  incompleteUi = uiError;
  return publishCache(next, currentDir);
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
  return [...ensureCache(true).values()].map((entry) => summarizeRulePack(entry));
}

function listRulePacks() {
  return [...ensureCache().values()].map((e) => summarizeRulePack(e));
}

function getAllRulePacks() {
  return [...ensureCache().values()].map((e) => e.pack);
}

function hasRulePacks() {
  return ensureCache().size > 0;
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
  if (incompleteUi) throw new Error("规则库读取失败，请恢复文件并重新加载后再保存");
  const uiObj = Object.create(null);
  for (const [id, entry] of map.entries()) {
    if (entry.source === "ui" && id && id !== "__proto__" && id !== "constructor" && id !== "prototype") {
      uiObj[id] = entry.pack;
    }
  }
  const storage = loadStorageModule();
  if (storage?.saveRulePacks) {
    if (storage.saveRulePacks(uiObj) === false) throw new Error("规则包保存失败");
  } else {
    writeJsonAtomicFallback(path.join(cacheDataDir, "rule_packs.json"), uiObj, true);
  }
  publishCache(map, cacheDataDir);
}

function saveRulePack(raw) {
  const v = validateRulePack(raw);
  if (!v.ok) throw new Error(v.error);
  const map = ensureCache();
  const rev = computePackRev(v.pack);
  const previous = map.get(v.pack.id);
  if (previous?.source === "ui" && previous.rev === rev) return summarizeRulePack(previous);
  const entry = { pack: v.pack, rev, source: "ui" };
  const next = new Map(map);
  next.set(v.pack.id, entry);
  persistUiMapFromCache(next);
  return summarizeRulePack(entry);
}

function deleteRulePack(id) {
  const key = String(id || "").trim();
  const map = ensureCache();
  if (incompleteUi) throw new Error("规则库读取失败，请恢复文件并重新加载后再删除");
  const existing = map.get(key);
  if (!existing) return false;
  if (existing.source === "ui") {
    const next = new Map(map);
    next.delete(key);
    persistUiMapFromCache(next);
    // 重新扫描：若磁盘 data/rule-packs/ 有同 id 文件则会露出来，否则彻底消失
    ensureCache(true);
    return true;
  }
  // 磁盘落盘文件：按扫描记录的路径删除
  const dropFile = existing.filePath || path.join(resolveDataDir(), "rule-packs", `${key}.json`);
  if (fs.existsSync(dropFile)) {
    fs.unlinkSync(dropFile);
    ensureCache(true);
    return true;
  }
  return false;
}

function sameIds(previous, current) {
  return previous.length === current.length && previous.every((id, index) => id === current[index]);
}

function resolveRulePacksForBot(config) {
  const map = ensureCache();
  if (map.size === 0 || !config || typeof config !== "object") return [];
  const enabled = Array.isArray(config.settings?.rulePackIds) ? config.settings.rulePackIds : [];
  const disabled = Array.isArray(config.settings?.disabledRulePackIds) ? config.settings.disabledRulePackIds : [];
  const host = config.host || "";
  const port = Number(config.port) || 25565;
  const previous = bindings.get(config);
  if (previous && previous.host === host && previous.port === port &&
      sameIds(previous.enabled, enabled) && sameIds(previous.disabled, disabled)) {
    return previous.active.slice();
  }
  const enabledIds = new Set(enabled);
  const disabledIds = new Set(disabled);
  const active = [];
  for (const { pack } of map.values()) {
    if (disabledIds.has(pack.id)) continue;
    if (enabledIds.has(pack.id) || matchRulePackHost(pack.matchHost, host, port)) {
      active.push(pack);
    }
  }
  bindings.set(config, { host, port, enabled: [...enabled], disabled: [...disabled], active });
  return active.slice();
}

function loadBotRulePackStats(botId) {
  const storage = loadStorageModule();
  if (storage?.loadRulePackStats) return storage.loadRulePackStats(botId);
  const safeId = String(botId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return readJsonFileFallback(path.join(resolveDataDir(), `rulepack-stats-${safeId}.json`), null);
}

function saveBotRulePackStats(botId, data, periodic = false) {
  try {
    const storage = loadStorageModule();
    if (periodic && storage?.queueRulePackStats) return storage.queueRulePackStats(botId, data);
    if (storage?.saveRulePackStats) return storage.saveRulePackStats(botId, data);
    const safeId = String(botId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
    writeJsonAtomicFallback(path.join(resolveDataDir(), `rulepack-stats-${safeId}.json`), data, false);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  rulePackScanIncomplete,
  reloadRulePacks,
  listRulePacks,
  getAllRulePacks,
  hasRulePacks,
  getRulePack,
  getRulePackRev,
  saveRulePack,
  deleteRulePack,
  summarizeRulePack,
  resolveRulePacksForBot,
  loadBotRulePackStats,
  saveBotRulePackStats,
};
