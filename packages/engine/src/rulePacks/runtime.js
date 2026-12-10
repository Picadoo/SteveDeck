// 通用服务器规则包运行时：
// 负责多桶分类（classify）、物品单价估值与近 10 分钟滑动产率（pricing）、
// 规则联动动作（reactions：chat_regex / rule_hit / idle_zero → cmd / run_script / toggle_module / notify）、
// 持久化统计落盘（persist）以及快捷指令动作（quickActions）。
const path = require("path");
const { isChatBlocked } = require("../utils/chatSafety");
const { validatePattern } = require("../utils/safePattern");
const { stripColor } = require("../utils/monitorParse");
const { FORBIDDEN_KEYS } = require("./schema");
const { getRulePack, loadBotRulePackStats, resolveRulePacksForBot, saveBotRulePackStats } = require("./store");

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
  let classifyByRuleId = new Map();
  let pricingSpecs = [];
  let reactions = [];
  const lastHitAt = new Map();
  const reactionCooldowns = new Map();
  const reactionHits = new Map();
  const reactionFingerprints = new Map();
  let idleTimer = null;
  let persistTimer = null;
  let closed = false;

  const toNullDict = (src) => {
    const out = Object.create(null);
    if (src && typeof src === "object" && !Array.isArray(src)) {
      for (const k of Object.keys(src)) {
        if (!FORBIDDEN_KEYS.has(k)) out[k] = src[k];
      }
    }
    return out;
  };

  botInstance._rulePackBucketStates = toNullDict(botInstance._rulePackBucketStates);
  const bucketStates = botInstance._rulePackBucketStates;

  function ensureBucketState(ruleId, spec, now) {
    if (FORBIDDEN_KEYS.has(ruleId)) return null;
    if (!Object.hasOwn(bucketStates, ruleId)) {
      bucketStates[ruleId] = {
        startedAt: now,
        escapes: 0,
        buckets: Object.create(null),
        recent: [],
      };
    }
    const st = bucketStates[ruleId];
    if (!st.buckets || Object.getPrototypeOf(st.buckets) !== null) {
      st.buckets = toNullDict(st.buckets);
    }
    if (spec) {
      for (const b of spec.buckets) {
        if (FORBIDDEN_KEYS.has(b.key)) continue;
        if (!Object.hasOwn(st.buckets, b.key)) {
          st.buckets[b.key] = { label: b.label, total: 0, byName: Object.create(null) };
        } else {
          st.buckets[b.key].label = b.label;
          if (!st.buckets[b.key].byName || Object.getPrototypeOf(st.buckets[b.key].byName) !== null) {
            st.buckets[b.key].byName = toNullDict(st.buckets[b.key].byName);
          }
        }
      }
      if (!FORBIDDEN_KEYS.has(spec.defaultBucket) && !Object.hasOwn(st.buckets, spec.defaultBucket)) {
        st.buckets[spec.defaultBucket] = { label: spec.defaultLabel, total: 0, byName: Object.create(null) };
      }
    }
    return st;
  }

  function hasAnyPersistRule() {
    const manual = Array.isArray(botInstance._monitorRules) ? botInstance._monitorRules : [];
    return manual.some((r) => !!r?.persist) || packRules.some((r) => !!r?.persist);
  }

  function loadPersistedStatsOnce() {
    if (botInstance._rulePackStatsLoaded) return;
    if (!hasAnyPersistRule()) return;
    botInstance._rulePackStatsLoaded = true;
    const botId = botInstance.config?.id;
    if (!botId) return;
    const saved = loadBotRulePackStats(botId);
    if (!saved || typeof saved !== "object") return;

    const persistIds = new Set(
      [...(Array.isArray(botInstance._monitorRules) ? botInstance._monitorRules : []), ...packRules]
        .filter((r) => r?.persist)
        .map((r) => r.id),
    );
    if (saved.monitorStats && typeof saved.monitorStats === "object") {
      if (!botInstance._monitorStats || Object.getPrototypeOf(botInstance._monitorStats) !== null) {
        botInstance._monitorStats = toNullDict(botInstance._monitorStats);
      }
      for (const [id, st] of Object.entries(saved.monitorStats)) {
        if (FORBIDDEN_KEYS.has(id) || !persistIds.has(id) || Object.hasOwn(botInstance._monitorStats, id)) continue;
        if (st && typeof st === "object") {
          const cleanSt = { ...st };
          if (cleanSt.byKey && typeof cleanSt.byKey === "object") cleanSt.byKey = toNullDict(cleanSt.byKey);
          botInstance._monitorStats[id] = cleanSt;
        }
      }
    }
    if (saved.bucketStates && typeof saved.bucketStates === "object") {
      const now = Date.now();
      for (const [id, b] of Object.entries(saved.bucketStates)) {
        if (!FORBIDDEN_KEYS.has(id) && persistIds.has(id) && !Object.hasOwn(bucketStates, id) && b && typeof b === "object") {
          const cleanBuckets = toNullDict(b.buckets);
          for (const bk of Object.keys(cleanBuckets)) {
            const entry = cleanBuckets[bk];
            if (entry && typeof entry === "object") {
              cleanBuckets[bk] = {
                label: typeof entry.label === "string" ? entry.label : bk,
                total: Number.isFinite(Number(entry.total)) ? Number(entry.total) : 0,
                byName: toNullDict(entry.byName),
              };
            } else {
              delete cleanBuckets[bk];
            }
          }
          bucketStates[id] = {
            startedAt: Number.isFinite(Number(b.startedAt)) ? Number(b.startedAt) : now,
            escapes: Number.isFinite(Number(b.escapes)) ? Number(b.escapes) : 0,
            buckets: cleanBuckets,
            recent: Array.isArray(b.recent) ? b.recent : [],
          };
        }
      }
    }
  }

  function save() {
    if (closed || !hasAnyPersistRule()) return;
    const botId = botInstance.config?.id;
    if (!botId) return;
    const persistIds = new Set(
      [...(Array.isArray(botInstance._monitorRules) ? botInstance._monitorRules : []), ...packRules]
        .filter((r) => r?.persist)
        .map((r) => r.id),
    );
    const monitorStats = {};
    for (const id of persistIds) {
      if (botInstance._monitorStats && Object.hasOwn(botInstance._monitorStats, id)) {
        monitorStats[id] = botInstance._monitorStats[id];
      }
    }
    const savedBuckets = {};
    for (const id of persistIds) {
      if (Object.hasOwn(bucketStates, id)) savedBuckets[id] = bucketStates[id];
    }
    saveBotRulePackStats(botId, { version: 1, updatedAt: Date.now(), monitorStats, bucketStates: savedBuckets });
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
    const needsIdle = reactions.some((r) => r.rx.trigger.type === "idle_zero");
    if (needsIdle && !idleTimer) {
      idleTimer = setInterval(() => {
        checkIdleWatchdogs(Date.now());
      }, 30000);
      idleTimer.unref?.();
    } else if (!needsIdle && idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }

    const needsPersist = hasAnyPersistRule();
    if (needsPersist && !persistTimer) {
      persistTimer = setInterval(() => {
        save();
      }, 30000);
      persistTimer.unref?.();
    } else if (!needsPersist && persistTimer) {
      clearInterval(persistTimer);
      persistTimer = null;
    }
  }

  function checkIdleWatchdogs(now) {
    if (closed || !botInstance.bot?.entity) return;
    for (const item of reactions) {
      const trig = item.rx.trigger;
      if (trig.type !== "idle_zero") continue;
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

  function reload() {
    if (closed) return { activePacks: [], packRules: [] };
    const now = Date.now();
    const username = botInstance.config?.username || "";
    activePacks = resolveRulePacksForBot(botInstance.config);

    // 1. monitorRules（按首次出现的 rule.id 去重）
    const seenRuleIds = new Set();
    const validReactionKeys = new Set();
    const validIdleRuleIds = new Set();
    packRules = [];
    classifyByRuleId = new Map();
    pricingSpecs = [];
    reactions = [];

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
          escapeRe: compilePattern(c.escapeRegex, username),
          buckets: c.buckets.map((b) => ({
            key: b.key,
            label: b.label,
            itemRe: compilePattern(b.when?.itemRegex, username),
            winRe: compilePattern(b.when?.windowTitleRegex, username),
            lineRe: compilePattern(b.when?.lineRegex, username),
            fishingActive: b.when?.fishingActive,
            recentBiteSec: b.when?.recentBiteSec,
          })),
        };
        classifyByRuleId.set(c.ruleId, compiledSpec);
      }
      if (pack.pricing) {
        const regexPrices = (pack.pricing.regexPrices || [])
          .map((rp) => ({ re: compilePattern(rp.pattern, ""), price: rp.price }))
          .filter((x) => !!x.re);
        pricingSpecs.push({
          packId: pack.id,
          unit: pack.pricing.unit || "游戏币",
          ruleId: pack.pricing.ruleId || null,
          bucketKey: pack.pricing.bucketKey || null,
          prices: pack.pricing.prices || {},
          regexPrices,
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
        reactions.push({
          key,
          packId: pack.id,
          rx,
          chatRe: rx.trigger.type === "chat_regex" ? compilePattern(rx.trigger.pattern, username) : null,
        });
        if (rx.trigger.type === "idle_zero") {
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
    const activeRuleIds = new Set(validIdleRuleIds);
    for (const ruleId of classifyByRuleId.keys()) activeRuleIds.add(ruleId);
    for (const r of packRules) activeRuleIds.add(r.id);
    if (Array.isArray(botInstance._monitorRules)) {
      for (const r of botInstance._monitorRules) {
        if (r?.id) activeRuleIds.add(r.id);
      }
    }
    for (const ruleId of Array.from(lastHitAt.keys())) {
      if (!activeRuleIds.has(ruleId)) lastHitAt.delete(ruleId);
    }

    loadPersistedStatsOnce();
    for (const [ruleId, spec] of classifyByRuleId.entries()) {
      ensureBucketState(ruleId, spec, now);
    }
    syncTimers();
    return { activePacks, packRules };
  }

  function unitPriceFor(pricing, itemName) {
    if (!pricing) return null;
    if (Object.hasOwn(pricing.prices, itemName)) return pricing.prices[itemName];
    for (const rp of pricing.regexPrices) {
      if (rp.re.test(itemName)) return rp.price;
    }
    return null;
  }

  function pricingForRule(ruleId) {
    return (
      pricingSpecs.find((p) => p.ruleId === ruleId) ||
      pricingSpecs.find((p) => !p.ruleId) ||
      null
    );
  }

  function classifyMatch(spec, matchInfo, now) {
    const winTitle = plainTitle(botInstance.bot?.currentWindow);
    const fishStats = typeof botInstance.getFishingStats === "function" ? botInstance.getFishingStats() : null;
    const fishingActive = !!botInstance.fishingActive;
    const biteAt = fishStats?.lastReelEvidence?.bite ? fishStats.lastReelEvidence.at : null;
    const item = String(matchInfo.key || matchInfo.rawVal || "").trim();
    const text = String(matchInfo.text || "");

    for (const b of spec.buckets) {
      if (b.itemRe && !b.itemRe.test(item)) continue;
      if (b.winRe && !b.winRe.test(winTitle)) continue;
      if (b.lineRe && !b.lineRe.test(text)) continue;
      if (typeof b.fishingActive === "boolean" && b.fishingActive !== fishingActive) continue;
      if (b.recentBiteSec !== undefined && b.recentBiteSec > 0) {
        const ageMs = biteAt != null && now >= biteAt ? now - biteAt : Infinity;
        if (ageMs > b.recentBiteSec * 1000) continue;
      }
      return b.key;
    }
    return spec.defaultBucket;
  }

  function onMessage(_jsonMsg, text, now) {
    if (closed) return false;
    let changed = false;
    for (const [ruleId, spec] of classifyByRuleId.entries()) {
      if (spec.escapeRe?.test(text)) {
        const st = ensureBucketState(ruleId, spec, now);
        if (st) {
          st.escapes = (st.escapes || 0) + 1;
          changed = true;
        }
      }
    }
    for (const item of reactions) {
      if (item.rx.trigger.type !== "chat_regex" || !item.chatRe) continue;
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
    lastHitAt.set(rule.id, now);
    const spec = classifyByRuleId.get(rule.id);
    let hitBucketKey = null;

    if (spec) {
      const st = ensureBucketState(rule.id, spec, now);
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
        if (!FORBIDDEN_KEYS.has(itemName) && (Object.hasOwn(bucket.byName, itemName) || Object.keys(bucket.byName).length < 500)) {
          bucket.byName[itemName] = (Object.hasOwn(bucket.byName, itemName) ? bucket.byName[itemName] : 0) + count;
        }
        const pricing = pricingForRule(rule.id);
        const primaryBucket = pricing?.bucketKey || spec.buckets[0]?.key;
        if (!primaryBucket || hitBucketKey === primaryBucket) {
          st.recent.push({ at: now, count, item: itemName });
          st.recent = st.recent.filter((e) => now - e.at < 600000).slice(-2000);
        }
      }
    }

    for (const item of reactions) {
      const trig = item.rx.trigger;
      if (trig.type !== "rule_hit" || trig.ruleId !== rule.id) continue;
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

      const st = spec ? ensureBucketState(ruleId, spec, now) : null;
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

      let recentItems = 0;
      let recentValue = 0;
      let recentHasPrice = false;
      const startedAt = st?.startedAt || now;
      const windowMinutes = Math.max(1 / 60, Math.min(10, (now - startedAt) / 60000));
      if (st) {
        st.recent = st.recent.filter((e) => now - e.at < 600000);
        for (const e of st.recent) {
          recentItems += e.count;
          const unit = unitPriceFor(pricing, e.item);
          if (unit != null) {
            recentValue += e.count * unit;
            recentHasPrice = true;
          }
        }
      }

      ruleOut.packBuckets = {
        unit: pricing?.unit,
        ...(hasPricing ? { totalValue } : {}),
        recentItems,
        windowMinutes,
        recentPerMin: recentItems / windowMinutes,
        ...(recentHasPrice ? { recentValuePerHour: (recentValue / windowMinutes) * 60 } : {}),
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
    const now = Date.now();
    for (const k of Object.keys(bucketStates)) delete bucketStates[k];
    lastHitAt.clear();
    for (const [ruleId, spec] of classifyByRuleId.entries()) {
      ensureBucketState(ruleId, spec, now);
      lastHitAt.set(ruleId, now);
    }
    for (const item of reactions) {
      if (item.rx.trigger.type === "idle_zero") {
        lastHitAt.set(item.rx.trigger.ruleId, now);
      }
    }
    reactionCooldowns.clear();
    reactionHits.clear();
    save();
    pushStats();
  }

  function close() {
    if (closed) return;
    save();
    closed = true;
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    if (persistTimer) {
      clearInterval(persistTimer);
      persistTimer = null;
    }
  }

  reload();

  return {
    reload,
    getActivePacks: () => activePacks,
    getPackRules: () => packRules,
    hasMessageWork: () =>
      reactions.some((r) => r.rx.trigger.type === "chat_regex") ||
      [...classifyByRuleId.values()].some((s) => !!s.escapeRe),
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
