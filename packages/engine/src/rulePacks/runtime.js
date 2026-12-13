// 通用服务器规则包运行时：
// 负责多桶分类（classify）、物品单价估值与近 10 分钟滑动产率（pricing）、
// 规则联动动作（reactions：chat_regex / rule_hit / idle_zero → cmd / run_script / toggle_module / notify）、
// 持久化统计落盘（persist）以及快捷指令动作（quickActions）。
const path = require("path");
const { isChatBlocked } = require("../utils/chatSafety");
const { validatePattern } = require("../utils/safePattern");
const { stripColor, ensureMonitorKey } = require("../utils/monitorParse");
const { FORBIDDEN_KEYS } = require("./schema");
const { getAllRulePacks, getRulePack, loadBotRulePackStats, resolveRulePacksForBot, rulePackScanIncomplete, saveBotRulePackStats } = require("./store");

const RECENT_LIMIT = 2000;
const RECENT_MS = 600000;
const PRICE_CACHE_LIMIT = 256;
const persistenceByBot = new WeakMap();
const initialCount = () => 0;

class RecentWindow {
  constructor(saved, now) {
    this.entries = [];
    this.start = 0;
    this.length = 0;
    this.resetPricing();
    if (!Array.isArray(saved)) return;
    for (const entry of saved) {
      if (!Number.isFinite(entry?.at) || !Number.isFinite(entry.count) || typeof entry.item !== "string") continue;
      if (entry.at > now || now - entry.at >= RECENT_MS) continue;
      this.push(entry.at, entry.count, entry.item);
    }
  }

  prune(now, reserve = 0) {
    while (this.length && (this.length + reserve > RECENT_LIMIT || now - this.entries[this.start].at >= RECENT_MS)) {
      this.entries[this.start] = undefined;
      if (this.units) this.units[this.start] = undefined;
      this.summary = null;
      this.start = (this.start + 1) % RECENT_LIMIT;
      this.length--;
    }
  }

  push(at, count, item) {
    this.prune(at, 1);
    this.entries[(this.start + this.length) % RECENT_LIMIT] = { at, count, item };
    this.length++;
  }

  resetPricing() {
    this.units = null;
    this.summary = null;
  }

  summarize(now, pricing, unitPriceFor) {
    this.prune(now);
    const summary = this.summary ??= { length: 0, items: 0, value: 0, priced: false };
    while (summary.length < this.length) {
      const index = (this.start + summary.length) % RECENT_LIMIT;
      const entry = this.entries[index];
      let unit = this.units?.[index];
      if (unit === undefined) {
        unit = unitPriceFor(pricing, entry.item);
        if (pricing?.priceCache && (pricing.priceCache.size >= PRICE_CACHE_LIMIT || entry.item.length > 120)) {
          (this.units ??= [])[index] = unit;
        }
      }
      summary.items += entry.count;
      if (unit != null) {
        summary.value += entry.count * unit;
        summary.priced = true;
      }
      summary.length++;
    }
    return summary;
  }

  *[Symbol.iterator]() {
    for (let index = 0; index < this.length; index++) {
      yield this.entries[(this.start + index) % RECENT_LIMIT];
    }
  }
}

function loadNotifyModule() {
  try {
    return require("../notify/webhook");
  } catch (_) {
    /* src 态直跑单测时动态加载编译产物，避免静态 require 触发 TS5055 */
  }
  try {
    return require(path.resolve(__dirname, "../../dist/notify/webhook"));
  } catch (_) {
    return null;
  }
}

function escapeRegExp(s) {
  return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePattern(pattern, username, flags = "") {
  if (!pattern) return null;
  const normalized = username ? String(pattern).replace(/\{username\}/g, "player") : String(pattern);
  if (!validatePattern(normalized).ok) return null;
  const resolved = username
    ? String(pattern).replace(/\{username\}/g, escapeRegExp(username))
    : String(pattern);
  try {
    return new RegExp(resolved, flags);
  } catch (_) {
    return null;
  }
}

function renderTemplate(tpl, ctx) {
  return String(tpl || "")
    .replace(/\{username\}/g, String(ctx.username ?? ""))
    .replace(/\{host\}/g, String(ctx.host ?? ""))
    .replace(/\{item\}/g, String(ctx.item ?? ""))
    .replace(/\{value\}/g, String(ctx.value ?? ""))
    .replace(/\{ruleId\}/g, String(ctx.ruleId ?? ""))
    .replace(/\{minutes\}/g, String(ctx.minutes ?? ""));
}

function plainTitle(win) {
  if (!win?.title) return "";
  try {
    const raw = typeof win.title === "string" ? win.title : JSON.stringify(win.title);
    return stripColor(raw);
  } catch (_) {
    return "";
  }
}

function dispatchToggleModule(botInstance, moduleName, active) {
  const on = !!active;
  const persist = (mutate) => {
    if (!botInstance.config) return;
    botInstance.config.settings = botInstance.config.settings || {};
    mutate(botInstance.config.settings);
    botInstance.saveConfig?.();
  };
  switch (moduleName) {
    case "combat":
      if (botInstance.combatConfig) botInstance.combatConfig.enabled = on;
      persist((s) => { s.combat = on; });
      return true;
    case "fishing":
      if (typeof botInstance.setFishing === "function") botInstance.setFishing(on);
      else botInstance.fishingActive = on;
      persist((s) => { s.fishing = !!botInstance.fishingActive; });
      return true;
    case "automine":
      botInstance.toggleAutoMine?.(on);
      persist((s) => { s.autoMine = { active: on, config: botInstance.autoMineTask?.config || {} }; });
      return true;
    case "auto_farm":
      botInstance.toggleAutoFarm?.(on);
      persist((s) => { s.autoFarm = on ? botInstance.farmTask?.config || {} : undefined; });
      return true;
    case "mob_hunter":
      botInstance.toggleMobHunter?.(on);
      persist((s) => { s.mobHunter = { active: on, config: botInstance.mobHunterTask?.config || {} }; });
      return true;
    case "follow":
      botInstance.toggleFollow?.(on);
      persist((s) => { s.follow = { active: on, config: botInstance.followTask?.config || {} }; });
      return true;
    case "trash_cleaner":
      botInstance.toggleTrashCleaner?.(on);
      persist((s) => { s.trash_cleaner = { active: on, items: botInstance.trashCleanerTask?.items || [] }; });
      return true;
    case "auto_use":
      botInstance.toggleAutoUse?.(on);
      persist((s) => { s.autoUse = { active: on, rules: botInstance.autoUseTask?.rules || [] }; });
      return true;
    case "auto_chat":
      botInstance.toggleAutoChat?.(on);
      persist((s) => { s.autoChat = { active: on, config: botInstance.autoChatTask?.config || {} }; });
      return true;
    case "player_watch":
      botInstance.togglePlayerWatch?.(on);
      persist((s) => { s.playerWatch = { active: on, config: { names: botInstance.playerWatchTask?.names || [], notify: !!botInstance.playerWatchTask?.notify } }; });
      return true;
    default:
      return false;
  }
}

function createRulePackRuntime(botInstance, callbacks = {}) {
  const pushStats = typeof callbacks.pushStats === "function" ? callbacks.pushStats : () => {};
  const logMsg = (msg) => {
    try {
      botInstance.uiLog?.(msg);
    } catch (_) { /* ignore */ }
  };

  let activePacks = [];
  let packRules = [];
  let patternCache = new Map();
  let patternUsername;
  let classifyByRuleId = new Map();
  let pricingSpecs = [];
  let chatReactions = [];
  let idleReactions = [];
  let ruleReactions = new Map();
  let hasMessageWork = false;
  const lastHitAt = new Map();
  const reactionCooldowns = new Map();
  const reactionHits = new Map();
  const reactionFingerprints = new Map();
  let idleTimer = null;
  let persistTimer = null;
  let closed = false;
  let persistIds = new Set();
  let pendingWrite = null;
  const persistence = persistenceByBot.get(botInstance) || { dirty: false, savedIds: new Set(), paused: new Map() };
  persistenceByBot.set(botInstance, persistence);
  botInstance.retryRulePackSave = undefined;

  const toNullDict = (src, limit = Infinity) => {
    const out = Object.create(null);
    if (src && typeof src === "object" && !Array.isArray(src)) {
      let count = 0;
      for (const key of Object.keys(src)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        out[key] = src[key];
        if (++count >= limit) break;
      }
    }
    return out;
  };

  botInstance._rulePackBucketStates = toNullDict(botInstance._rulePackBucketStates);
  const bucketStates = botInstance._rulePackBucketStates;

  function hasBucketData(state) {
    return state && (state.escapes || state.recent.length || Object.values(state.buckets).some((bucket) => bucket.total));
  }

  function syncBucketState(ruleId, spec, now, previous) {
    const state = bucketStates[ruleId] ??= {
      startedAt: now,
      escapes: 0,
      buckets: Object.create(null),
      recent: new RecentWindow(),
    };
    if (!(state.recent instanceof RecentWindow)) state.recent = new RecentWindow(state.recent, now);
    if (!state.buckets || Object.getPrototypeOf(state.buckets) !== null) state.buckets = toNullDict(state.buckets);
    const labels = new Map(spec.buckets.map((bucket) => [bucket.key, bucket.label]));
    if (!labels.has(spec.defaultBucket)) labels.set(spec.defaultBucket, spec.defaultLabel);
    spec.primaryBucket = pricingForRule(ruleId)?.bucketKey || spec.buckets[0]?.key;
    const primaryChanged = previous
      ? previous.primaryBucket !== spec.primaryBucket
      : !Object.hasOwn(state.buckets, spec.primaryBucket);
    let changed = false;
    if (primaryChanged && state.recent.length) {
      state.recent = new RecentWindow();
      changed = true;
    }
    state.recent.resetPricing();
    for (const key of Object.keys(state.buckets)) {
      if (labels.has(key)) continue;
      delete state.buckets[key];
      changed = true;
    }
    for (const [key, label] of labels) {
      const bucket = state.buckets[key] ??= { total: 0, byName: Object.create(null) };
      bucket.label = label;
      if (!bucket.byName || Object.getPrototypeOf(bucket.byName) !== null) {
        bucket.byName = toNullDict(bucket.byName, 500);
      }
    }
    if (changed && persistIds.has(ruleId) && (pendingWrite?.ids ?? persistence.savedIds).has(ruleId)) markDirty();
  }

  function markDirty() {
    persistence.dirty = true;
    if (pendingWrite) pendingWrite.changed = true;
    if (!persistTimer) syncPersistTimer();
  }

  function loadPersistedStatsOnce(pausedIds, retainMissing) {
    const botId = botInstance.config?.id;
    if (!botId || botInstance._rulePackStatsLoaded || !persistIds.size) return;
    const saved = loadBotRulePackStats(botId);
    botInstance._rulePackStatsLoaded = true;
    if (!saved || typeof saved !== "object") return;
    if (retainMissing) {
      for (const source of [saved.monitorStats, saved.bucketStates]) {
        for (const id of Object.keys(source || {})) retainMissing(id);
      }
    }

    if (saved.monitorStats && typeof saved.monitorStats === "object") {
      if (!botInstance._monitorStats || Object.getPrototypeOf(botInstance._monitorStats) !== null) {
        botInstance._monitorStats = toNullDict(botInstance._monitorStats);
      }
      for (const [id, st] of Object.entries(saved.monitorStats)) {
        if (FORBIDDEN_KEYS.has(id) || (!persistIds.has(id) && !pausedIds.has(id)) || Object.hasOwn(botInstance._monitorStats, id)) continue;
        if (st && typeof st === "object") {
          const cleanSt = { ...st };
          if (cleanSt.byKey && typeof cleanSt.byKey === "object") cleanSt.byKey = toNullDict(cleanSt.byKey, 500);
          botInstance._monitorStats[id] = cleanSt;
          persistence.savedIds.add(id);
        }
      }
    }
    if (saved.bucketStates && typeof saved.bucketStates === "object") {
      const now = Date.now();
      for (const [id, b] of Object.entries(saved.bucketStates)) {
        if (!FORBIDDEN_KEYS.has(id) && (persistIds.has(id) || pausedIds.has(id)) && !Object.hasOwn(bucketStates, id) && b && typeof b === "object") {
          const cleanBuckets = toNullDict(b.buckets);
          for (const bk of Object.keys(cleanBuckets)) {
            const entry = cleanBuckets[bk];
            if (entry && typeof entry === "object") {
              cleanBuckets[bk] = {
                label: typeof entry.label === "string" ? entry.label : bk,
                total: Number.isFinite(Number(entry.total)) ? Number(entry.total) : 0,
                byName: toNullDict(entry.byName, 500),
              };
            } else {
              delete cleanBuckets[bk];
            }
          }
          bucketStates[id] = {
            startedAt: Number.isFinite(Number(b.startedAt)) ? Number(b.startedAt) : now,
            escapes: Number.isFinite(Number(b.escapes)) ? Number(b.escapes) : 0,
            buckets: cleanBuckets,
            recent: new RecentWindow(b.recent, now),
          };
          persistence.savedIds.add(id);
        }
      }
    }
  }

  function flushStats(periodic, retry = false) {
    const botId = botInstance.config?.id;
    if ((closed && !retry) || !botId || !persistence.dirty || (periodic && pendingWrite)) return;
    const now = Date.now();
    const monitorStats = Object.create(null);
    const savedBuckets = Object.create(null);
    const snapshotIds = new Set();
    function collect(id, stats, state) {
      if (stats) {
        monitorStats[id] = stats;
        snapshotIds.add(id);
      }
      if (state && (snapshotIds.has(id) || hasBucketData(state))) {
        state.recent.prune(now);
        savedBuckets[id] = { ...state, recent: Array.from(state.recent) };
        snapshotIds.add(id);
      }
    }
    for (const id of persistIds) collect(id, botInstance._monitorStats?.[id], bucketStates[id]);
    for (const [id, paused] of persistence.paused) collect(id, paused.stats, paused.state);
    if (!snapshotIds.size && !persistence.savedIds.size && !pendingWrite) {
      persistence.dirty = false;
      syncPersistTimer();
      return;
    }
    if (pendingWrite) {
      for (const id of pendingWrite.ids) persistence.savedIds.add(id);
    }
    const attempt = { ids: snapshotIds, changed: false };
    pendingWrite = attempt;
    const finish = (success) => {
      if (pendingWrite !== attempt) return;
      pendingWrite = null;
      if (success !== true) return;
      persistence.savedIds = attempt.ids;
      persistence.dirty = attempt.changed;
      syncPersistTimer();
    };
    const data = { version: 1, updatedAt: now, monitorStats, bucketStates: savedBuckets };
    const result = saveBotRulePackStats(botId, data, periodic);
    if (result && typeof result.then === "function") {
      result.then(finish, () => finish(false));
    } else {
      finish(result);
    }
  }

  function save() {
    flushStats(false);
  }

  function findBundledScript(name) {
    for (const pack of activePacks) {
      const hit = (pack.scripts || []).find((s) => s.name === name);
      if (hit) return hit;
    }
    return null;
  }

  function executeAction(action, label, ctx, cooldownKey, cooldownSec, now) {
    const cdMs = (Number(cooldownSec) || 30) * 1000;
    if (now - (reactionCooldowns.get(cooldownKey) || 0) < cdMs) return false;
    reactionCooldowns.set(cooldownKey, now);

    const tplCtx = {
      username: botInstance.config?.username || botInstance.bot?.username || "",
      host: botInstance.config?.host || "",
      ...ctx,
    };

    switch (action.type) {
      case "cmd": {
        const command = renderTemplate(action.command, tplCtx).trim();
        if (!command || isChatBlocked(command)) {
          logMsg(`[规则包:${label}] 指令被安全策略拦截`);
          return false;
        }
        if (!botInstance.bot?.entity) return false;
        logMsg(`[规则包:${label}] 发送指令: ${command}`);
        try {
          botInstance.bot.chat(command);
        } catch (e) {
          logMsg(`[规则包:${label}] 发送失败: ${e.message}`);
        }
        return true;
      }
      case "run_script": {
        const scriptName = action.script;
        if (botInstance._runningScript) {
          logMsg(`[规则包:${label}] 已有脚本「${botInstance._runningScript.name}」运行中，跳过触发「${scriptName}」`);
          return false;
        }
        const bundled = findBundledScript(scriptName);
        if (bundled && typeof botInstance.runSteps === "function") {
          logMsg(`[规则包:${label}] 启动内置脚本: ${scriptName}`);
          botInstance.runSteps(bundled.steps, bundled.name);
          return true;
        }
        if (botInstance._scripts?.[scriptName] && typeof botInstance.startScript === "function") {
          logMsg(`[规则包:${label}] 启动脚本: ${scriptName}`);
          botInstance.startScript(scriptName);
          return true;
        }
        logMsg(`[规则包:${label}] 未找到脚本「${scriptName}」`);
        return false;
      }
      case "toggle_module": {
        logMsg(`[规则包:${label}] ${action.active ? "开启" : "关闭"}模块 ${action.module}`);
        return dispatchToggleModule(botInstance, action.module, action.active);
      }
      case "notify": {
        const message = renderTemplate(action.message, tplCtx);
        const wh = loadNotifyModule();
        logMsg(`[规则包:${label}] 告警通知: ${message}`);
        wh?.publishBotEvent?.({
          kind: "rule",
          botId: botInstance.config?.id,
          username: tplCtx.username,
          host: tplCtx.host,
          message,
        });
        return true;
      }
      default:
        return false;
    }
  }

  function syncTimers() {
    if (closed) return;
    const needsIdle = idleReactions.length > 0;
    if (needsIdle && !idleTimer) {
      idleTimer = setInterval(() => {
        checkIdleWatchdogs(Date.now());
      }, 30000);
      idleTimer.unref?.();
    } else if (!needsIdle && idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }

    syncPersistTimer();
  }

  function syncPersistTimer() {
    const needsPersist = !closed && persistence.dirty && !!botInstance.config?.id;
    if (needsPersist && !persistTimer) {
      persistTimer = setInterval(() => {
        flushStats(true);
      }, 30000);
      persistTimer.unref?.();
    } else if (!needsPersist && persistTimer) {
      clearInterval(persistTimer);
      persistTimer = null;
    }
  }

  function checkIdleWatchdogs(now) {
    if (closed || !botInstance.bot?.entity) return;
    for (const item of idleReactions) {
      const trig = item.rx.trigger;
      const last = lastHitAt.get(trig.ruleId) ?? now;
      lastHitAt.set(trig.ruleId, last);
      const mins = (now - last) / 60000;
      if (mins >= trig.minutes) {
        executeAction(
          item.rx.action,
          item.rx.label,
          { ruleId: trig.ruleId, minutes: Math.floor(mins) },
          item.key,
          item.rx.cooldownSec || 30,
          now,
        );
      }
    }
  }

  function syncRuleStats(now, previousSpecs) {
    const manual = Array.isArray(botInstance._monitorRules) ? botInstance._monitorRules : [];
    const activeRules = new Map(packRules.map((rule) => [rule.id, rule]));
    for (const rule of manual) {
      if (rule?.id) activeRules.set(rule.id, rule);
    }
    const previousIds = persistIds;
    persistIds = new Set();
    for (const [id, rule] of activeRules) {
      if (rule.persist && !FORBIDDEN_KEYS.has(id)) persistIds.add(id);
    }
    const pausedIds = new Set();
    for (const pack of getAllRulePacks()) {
      for (const rule of pack.monitorRules || []) {
        if (rule.persist && !activeRules.has(rule.id) && !FORBIDDEN_KEYS.has(rule.id)) pausedIds.add(rule.id);
      }
    }
    const retainMissing = rulePackScanIncomplete() ? (id) => {
      if (!activeRules.has(id) && !FORBIDDEN_KEYS.has(id)) pausedIds.add(id);
    } : null;
    if (retainMissing) {
      previousIds.forEach(retainMissing);
      for (const id of persistence.paused.keys()) retainMissing(id);
    }
    loadPersistedStatsOnce(pausedIds, retainMissing);
    for (const [id, paused] of persistence.paused) {
      if (pausedIds.has(id)) continue;
      persistence.paused.delete(id);
      if (!persistIds.has(id)) continue;
      if (paused.stats) (botInstance._monitorStats ??= Object.create(null))[id] = paused.stats;
      if (paused.state) bucketStates[id] = paused.state;
    }
    for (const id of pausedIds) {
      if (!previousIds.has(id) && !persistence.savedIds.has(id)) continue;
      const stats = botInstance._monitorStats?.[id];
      const state = bucketStates[id];
      if (stats || hasBucketData(state)) persistence.paused.set(id, { stats, state });
    }
    for (const id of Object.keys(botInstance._monitorStats || {})) {
      if (!activeRules.has(id)) delete botInstance._monitorStats[id];
    }
    for (const id of classifyByRuleId.keys()) {
      if (!activeRules.has(id)) classifyByRuleId.delete(id);
    }
    const trackedIds = pendingWrite?.ids ?? persistence.savedIds;
    for (const id of Object.keys(bucketStates)) {
      if (classifyByRuleId.has(id)) continue;
      delete bucketStates[id];
      if (trackedIds.has(id) && !persistence.paused.has(id)) markDirty();
    }
    for (const [ruleId, spec] of classifyByRuleId) {
      syncBucketState(ruleId, spec, now, previousSpecs.get(ruleId));
    }
    for (const id of persistIds) {
      if (previousIds.has(id) || trackedIds.has(id)) continue;
      if (botInstance._monitorStats?.[id] || hasBucketData(bucketStates[id])) markDirty();
    }
    for (const id of trackedIds) {
      if (!persistIds.has(id) && !persistence.paused.has(id)) markDirty();
    }
    if (!persistIds.size) save();
  }

  function reload() {
    if (closed) return { activePacks: [], packRules: [] };
    const now = Date.now();
    const username = botInstance.config?.username || "";
    activePacks = resolveRulePacksForBot(botInstance.config);
    const previousPatterns = username === patternUsername ? patternCache : null;
    patternUsername = username;
    patternCache = new Map();
    function compile(pattern, interpolate = true) {
      if (!pattern) return null;
      const key = interpolate ? `user:${pattern}` : `raw:${pattern}`;
      if (!patternCache.has(key)) {
        const compiled = previousPatterns?.has(key)
          ? previousPatterns.get(key)
          : compilePattern(pattern, interpolate ? username : "");
        patternCache.set(key, compiled);
      }
      return patternCache.get(key);
    }

    // 1. monitorRules（按首次出现的 rule.id 去重）
    const seenRuleIds = new Set();
    const validReactionKeys = new Set();
    const validIdleRuleIds = new Set();
    const previousSpecs = classifyByRuleId;
    packRules = [];
    classifyByRuleId = new Map();
    pricingSpecs = [];
    chatReactions = [];
    idleReactions = [];
    ruleReactions = new Map();

    for (const pack of activePacks) {
      for (const r of pack.monitorRules || []) {
        if (seenRuleIds.has(r.id)) continue;
        seenRuleIds.add(r.id);
        packRules.push({ ...r, sourcePackId: pack.id });
      }
      for (const c of pack.classify || []) {
        if (classifyByRuleId.has(c.ruleId)) continue;
        const compiledSpec = {
          ruleId: c.ruleId,
          defaultBucket: c.defaultBucket || "other",
          defaultLabel: c.defaultLabel || "其他",
          escapeRe: compile(c.escapeRegex),
          buckets: c.buckets.map((b) => ({
            key: b.key,
            label: b.label,
            itemRe: compile(b.when?.itemRegex),
            winRe: compile(b.when?.windowTitleRegex),
            lineRe: compile(b.when?.lineRegex),
            fishingActive: b.when?.fishingActive,
            recentBiteSec: b.when?.recentBiteSec,
          })),
        };
        classifyByRuleId.set(c.ruleId, compiledSpec);
      }
      if (pack.pricing) {
        const regexPrices = (pack.pricing.regexPrices || [])
          .map((rp) => ({ re: compile(rp.pattern, false), price: rp.price }))
          .filter((x) => !!x.re);
        pricingSpecs.push({
          packId: pack.id,
          unit: pack.pricing.unit || "游戏币",
          ruleId: pack.pricing.ruleId || null,
          bucketKey: pack.pricing.bucketKey || null,
          prices: pack.pricing.prices || {},
          regexPrices,
          priceCache: regexPrices.length ? new Map() : null,
        });
      }
      for (const rx of pack.reactions || []) {
        if (!rx.enabled) continue;
        const key = `${pack.id}:${rx.id}`;
        const fp = JSON.stringify(rx);
        const changed = reactionFingerprints.get(key) !== fp;
        reactionFingerprints.set(key, fp);
        if (changed) {
          reactionCooldowns.delete(key);
          reactionHits.delete(key);
        }
        validReactionKeys.add(key);
        const item = { key, packId: pack.id, rx };
        if (rx.trigger.type === "chat_regex") {
          const chatRe = compile(rx.trigger.pattern);
          if (chatRe) chatReactions.push({ ...item, chatRe });
        } else if (rx.trigger.type === "rule_hit") {
          const group = ruleReactions.get(rx.trigger.ruleId);
          if (group) group.push(item);
          else ruleReactions.set(rx.trigger.ruleId, [item]);
        } else if (rx.trigger.type === "idle_zero") {
          idleReactions.push(item);
          validIdleRuleIds.add(rx.trigger.ruleId);
          if (changed || !lastHitAt.has(rx.trigger.ruleId)) {
            lastHitAt.set(rx.trigger.ruleId, now);
          }
        }
      }
    }

    // P2-36：热更新时清除已停用、删除或改写的旧反应冷却/次数/空闲计时
    for (const k of Array.from(reactionFingerprints.keys())) {
      if (!validReactionKeys.has(k)) {
        reactionFingerprints.delete(k);
        reactionCooldowns.delete(k);
        reactionHits.delete(k);
      }
    }
    for (const ruleId of lastHitAt.keys()) {
      if (!validIdleRuleIds.has(ruleId)) lastHitAt.delete(ruleId);
    }

    syncRuleStats(now, previousSpecs);
    hasMessageWork = chatReactions.length > 0 ||
      [...classifyByRuleId.values()].some((spec) => spec.escapeRe);
    syncTimers();
    return { activePacks, packRules };
  }

  function unitPriceFor(pricing, itemName) {
    if (!pricing) return null;
    if (Object.hasOwn(pricing.prices, itemName)) return pricing.prices[itemName];
    const cache = pricing.priceCache;
    if (!cache) return null;
    const saved = cache.get(itemName);
    if (saved !== undefined) return saved;
    let price = null;
    for (const rp of pricing.regexPrices) {
      if (rp.re.test(itemName)) {
        price = rp.price;
        break;
      }
    }
    if (cache.size < PRICE_CACHE_LIMIT && itemName.length <= 120) cache.set(itemName, price);
    return price;
  }

  function pricingForRule(ruleId) {
    return (
      pricingSpecs.find((p) => p.ruleId === ruleId) ||
      pricingSpecs.find((p) => !p.ruleId) ||
      null
    );
  }

  function classifyMatch(spec, matchInfo, now) {
    let winTitle;
    let biteAt;
    const item = String(matchInfo.key || matchInfo.rawVal || "").trim();
    const text = String(matchInfo.text || "");

    for (const b of spec.buckets) {
      if (b.itemRe && !b.itemRe.test(item)) continue;
      if (b.lineRe) {
        if (!matchInfo.messageToken || b.messageToken !== matchInfo.messageToken) {
          b.lineMatches = b.lineRe.test(text);
          b.messageToken = matchInfo.messageToken;
        }
        if (!b.lineMatches) continue;
      }
      if (typeof b.fishingActive === "boolean" && b.fishingActive !== !!botInstance.fishingActive) continue;
      if (b.winRe && !b.winRe.test(winTitle ??= plainTitle(botInstance.bot?.currentWindow))) continue;
      if (b.recentBiteSec !== undefined && b.recentBiteSec > 0) {
        if (biteAt === undefined) {
          const evidence = typeof botInstance.getFishingStats === "function"
            ? botInstance.getFishingStats()?.lastReelEvidence : null;
          biteAt = evidence?.bite ? evidence.at ?? null : null;
        }
        const ageMs = biteAt != null && now >= biteAt ? now - biteAt : Infinity;
        if (ageMs > b.recentBiteSec * 1000) continue;
      }
      return b.key;
    }
    return spec.defaultBucket;
  }

  function onMessage(_jsonMsg, text, now) {
    if (closed || !hasMessageWork) return false;
    let changed = false;
    for (const [ruleId, spec] of classifyByRuleId.entries()) {
      if (spec.escapeRe?.test(text)) {
        const st = bucketStates[ruleId];
        if (st) {
          st.escapes = (st.escapes || 0) + 1;
          if (persistIds.has(ruleId)) markDirty();
          changed = true;
        }
      }
    }
    for (const item of chatReactions) {
      const m = item.chatRe.exec(text);
      if (m) {
        executeAction(
          item.rx.action,
          item.rx.label,
          { value: m[1] ?? m[0], item: m[1] ?? "" },
          item.key,
          item.rx.cooldownSec || 30,
          now,
        );
      }
    }
    return changed;
  }

  function onRuleMatch(rule, matchInfo, now) {
    if (closed || FORBIDDEN_KEYS.has(rule.id)) return;
    if (persistIds.has(rule.id)) markDirty();
    if (lastHitAt.has(rule.id)) lastHitAt.set(rule.id, now);
    const spec = classifyByRuleId.get(rule.id);
    let hitBucketKey = null;

    if (spec) {
      const st = bucketStates[rule.id];
      hitBucketKey = classifyMatch(spec, matchInfo, now);
      if (st && hitBucketKey && !FORBIDDEN_KEYS.has(hitBucketKey)) {
        if (!Object.hasOwn(st.buckets, hitBucketKey)) {
          st.buckets[hitBucketKey] = { label: hitBucketKey, total: 0, byName: Object.create(null) };
        }
        const bucket = st.buckets[hitBucketKey];
        if (!bucket.byName || Object.getPrototypeOf(bucket.byName) !== null) {
          bucket.byName = toNullDict(bucket.byName);
        }
        const count = typeof matchInfo.val === "number" && Number.isFinite(matchInfo.val) ? matchInfo.val : 1;
        const itemName = String(matchInfo.key || matchInfo.rawVal || rule.label || "未命名").trim();
        bucket.total += count;
        if (!FORBIDDEN_KEYS.has(itemName)) {
          const previous = ensureMonitorKey(bucket.byName, itemName, initialCount);
          if (previous !== undefined) bucket.byName[itemName] = previous + count;
        }
        if (!spec.primaryBucket || hitBucketKey === spec.primaryBucket) st.recent.push(now, count, itemName);
      }
    }

    const matching = ruleReactions.get(rule.id);
    if (!matching) return;
    for (const item of matching) {
      const trig = item.rx.trigger;
      if (trig.bucketKey && hitBucketKey !== trig.bucketKey) continue;
      const prev = reactionHits.get(item.key) || 0;
      const nextCount = prev + 1;
      if (nextCount < (trig.everyCount || 1)) {
        reactionHits.set(item.key, nextCount);
        continue;
      }
      reactionHits.set(item.key, 0);
      executeAction(
        item.rx.action,
        item.rx.label,
        {
          ruleId: rule.id,
          item: matchInfo.key || "",
          value: matchInfo.rawVal ?? matchInfo.val ?? "",
        },
        item.key,
        item.rx.cooldownSec || 30,
        now,
      );
    }
  }

  function enrich(out, now) {
    for (const [ruleId, ruleOut] of Object.entries(out)) {
      if (!ruleOut || ruleOut.fishingIncome || ruleOut.fishingValuation) continue;
      const spec = classifyByRuleId.get(ruleId);
      const pricing = pricingForRule(ruleId);
      if (!spec && !(pricing && pricing.ruleId === ruleId)) continue;

      const st = spec ? bucketStates[ruleId] : null;
      const bucketsOut = [];
      let totalValue = 0;
      let hasPricing = false;

      if (st) {
        const order = [...spec.buckets.map((b) => b.key), spec.defaultBucket];
        const uniqueKeys = [...new Set([...order, ...Object.keys(st.buckets)])];
        for (const key of uniqueKeys) {
          const b = st.buckets[key];
          if (!b) continue;
          const byNameOut = {};
          let bucketValue = 0;
          let bucketHasPrice = false;
          const applyPrice = !pricing?.bucketKey || pricing.bucketKey === key;
          const sortedItems = Object.entries(b.byName).sort((a, z) => z[1] - a[1]);
          for (const [itemName, count] of sortedItems) {
            const unit = applyPrice ? unitPriceFor(pricing, itemName) : null;
            const value = unit != null ? unit * count : null;
            if (value != null) {
              bucketValue += value;
              totalValue += value;
              bucketHasPrice = true;
              hasPricing = true;
            }
            byNameOut[itemName] = unit != null ? { count, unit, value } : { count };
          }
          bucketsOut.push({
            key,
            label: b.label,
            total: b.total,
            value: bucketHasPrice ? bucketValue : null,
            byName: byNameOut,
          });
        }
      } else if (pricing && ruleOut.byKey) {
        const byNameOut = {};
        let bucketValue = 0;
        let bucketHasPrice = false;
        let totalCount = 0;
        for (const [itemName, ks] of Object.entries(ruleOut.byKey)) {
          const count = Number(ks.total) || Number(ks.count) || 0;
          totalCount += count;
          const unit = unitPriceFor(pricing, itemName);
          const value = unit != null ? unit * count : null;
          if (value != null) {
            bucketValue += value;
            totalValue += value;
            bucketHasPrice = true;
            hasPricing = true;
          }
          byNameOut[itemName] = unit != null ? { count, unit, value } : { count };
        }
        bucketsOut.push({
          key: "all",
          label: "全部",
          total: totalCount,
          value: bucketHasPrice ? bucketValue : null,
          byName: byNameOut,
        });
      }

      const recent = st?.recent.summarize(now, pricing, unitPriceFor);
      const recentItems = recent?.items ?? 0;
      const startedAt = st?.startedAt || now;
      const windowMinutes = Math.max(1 / 60, Math.min(10, (now - startedAt) / 60000));

      ruleOut.packBuckets = {
        unit: pricing?.unit,
        ...(hasPricing ? { totalValue } : {}),
        recentItems,
        windowMinutes,
        recentPerMin: recentItems / windowMinutes,
        ...(recent?.priced ? { recentValuePerHour: (recent.value / windowMinutes) * 60 } : {}),
        ...(st?.escapes ? { escapes: st.escapes } : {}),
        buckets: bucketsOut,
      };
    }
  }

  async function runQuickAction(packId, actionId) {
    if (closed) throw new Error("机器人已离线");
    const pack = activePacks.find((p) => p.id === packId) || getRulePack(packId);
    if (!pack) throw new Error(`规则包不存在: ${packId}`);
    const qa = (pack.quickActions || []).find((q) => q.id === actionId);
    if (!qa) throw new Error(`快捷动作不存在: ${actionId}`);

    const tplCtx = {
      username: botInstance.config?.username || botInstance.bot?.username || "",
      host: botInstance.config?.host || "",
    };

    if (qa.kind === "cmd") {
      if (!botInstance.bot?.entity) throw new Error("机器人未在线");
      const command = renderTemplate(qa.command, tplCtx).trim();
      if (!command || isChatBlocked(command)) throw new Error("指令被安全策略拦截");
      botInstance.bot.chat(command);
      return { ok: true, label: qa.label };
    }
    if (qa.kind === "script") {
      if (!botInstance.bot?.entity) throw new Error("机器人未在线");
      if (botInstance._runningScript) throw new Error(`已有脚本在运行 (${botInstance._runningScript.name})`);
      const bundled = (pack.scripts || []).find((s) => s.name === qa.script) || findBundledScript(qa.script);
      if (bundled && typeof botInstance.runSteps === "function") {
        const res = botInstance.runSteps(bundled.steps, bundled.name);
        if (res && res.success === false) throw new Error(res.error || "执行失败");
        return { ok: true, label: qa.label };
      }
      if (botInstance._scripts?.[qa.script] && typeof botInstance.startScript === "function") {
        botInstance.startScript(qa.script);
        return { ok: true, label: qa.label };
      }
      throw new Error(`未找到脚本「${qa.script}」`);
    }
    if (qa.kind === "mod_key") {
      const { pressMenuKey } = require("../modules/mod_menu_key");
      const res = await pressMenuKey(botInstance, qa.provider || "dragoncore", qa.key || "G");
      return { ok: true, label: qa.label, menu: res?.menu || null };
    }
    throw new Error("未知快捷动作类型");
  }

  function reset() {
    if (closed) return;
    persistence.paused.clear();
    const now = Date.now();
    for (const k of Object.keys(bucketStates)) delete bucketStates[k];
    lastHitAt.clear();
    for (const [ruleId, spec] of classifyByRuleId.entries()) {
      syncBucketState(ruleId, spec, now);
    }
    for (const item of idleReactions) {
      lastHitAt.set(item.rx.trigger.ruleId, now);
    }
    reactionCooldowns.clear();
    reactionHits.clear();
    if (persistence.savedIds.size || pendingWrite) markDirty();
    save();
    pushStats();
  }

  function close() {
    if (closed) return !persistence.dirty;
    save();
    if (persistence.dirty) {
      botInstance.retryRulePackSave = () => {
        flushStats(false, true);
        if (!persistence.dirty) botInstance.retryRulePackSave = undefined;
        return !persistence.dirty;
      };
    }
    closed = true;
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    if (persistTimer) {
      clearInterval(persistTimer);
      persistTimer = null;
    }
    return !persistence.dirty;
  }

  reload();

  return {
    reload,
    getActivePacks: () => activePacks,
    getPackRules: () => packRules,
    hasMessageWork: () => hasMessageWork,
    onMessage,
    onRuleMatch,
    enrich,
    runQuickAction,
    reset,
    save,
    close,
  };
}

module.exports = {
  createRulePackRuntime,
};
