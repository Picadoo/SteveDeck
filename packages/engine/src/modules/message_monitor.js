// 通用服务器消息监听统计：用可配置正则规则匹配聊天消息、抽取数值、按方式聚合。
// 通法通解——每个服务器的「金币/经验/灵魂空间…」格式不同，靠规则适配，引擎本身不写死任何服务器。
//
// 规则: { id, label, enabled, pattern(对去色码纯文本匹配,含一个捕获组=值), valueGroup(默认1),
//         numberMode(是否把捕获值解析为数字), agg: sum|count|last|max|rate }
// 统计: ruleId -> { total, count, last, max, firstAt, lastAt }；按 _bid 推送给前端。
// 规则持久化在 settings.monitorRules（跨重启）；统计为本次引擎会话累计，跨「重连」保留、引擎重启或手动重置才清。

const { validatePattern } = require("../utils/safePattern");
const { parseNum, stripColor, monitorText, ensureMonitorKey } = require("../utils/monitorParse");
const { ServerEvents } = require("@mcbot/protocol"); // 事件名统一走协议常量，杜绝两端字符串漂移
const { createRulePackRuntime } = require("../rulePacks/runtime");

const createKeyStats = () => ({ count: 0, total: 0, last: null, max: null });
const TOP_KEYS = 30;

function topMonitorKeys(byKey) {
  const keys = Object.keys(byKey);
  const compare = (left, right) =>
    byKey[right].total - byKey[left].total || byKey[right].count - byKey[left].count;
  if (keys.length <= TOP_KEYS) return keys.sort(compare);
  const top = [];
  for (const key of keys) {
    const stats = byKey[key];
    if (!Number.isFinite(stats.total) || !Number.isFinite(stats.count)) {
      return keys.sort(compare).slice(0, TOP_KEYS);
    }
    if (top.length === TOP_KEYS && compare(key, top[TOP_KEYS - 1]) >= 0) continue;
    let low = 0;
    let high = top.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compare(key, top[middle]) < 0) high = middle;
      else low = middle + 1;
    }
    top.splice(low, 0, key);
    if (top.length > TOP_KEYS) top.pop();
  }
  return top;
}

module.exports = (botInstance) => {
  const bot = botInstance.bot;
  let dirty = false;
  let closed = false;
  let resetting = false;
  const extension = require('../adapters').getServerAdapter(botInstance.config)?.createMonitor?.(botInstance, {
    pushStats: () => {
      if (!closed && !resetting) pushStats();
    },
  });
  const toSafeDict = (src) => {
    const d = Object.create(null);
    if (src && typeof src === "object") {
      for (const k of Object.keys(src)) d[k] = src[k];
    }
    return d;
  };
  botInstance._monitorStats = toSafeDict(botInstance._monitorStats);

  const loadRules = () => {
    const r = botInstance.config.settings?.monitorRules;
    return Array.isArray(r) ? r.filter((x) => x && !x.sourcePackId) : [];
  };
  botInstance._monitorRules = loadRules();

  const packRuntime = createRulePackRuntime(botInstance);

  let rules = [];
  let compiled = [];
  let hasEnabledRules = false;
  const compile = () => {
    const manual = Array.isArray(botInstance._monitorRules) ? botInstance._monitorRules : [];
    const manualIds = new Set(manual.map((r) => r.id));
    const fromPacks = (packRuntime.getPackRules?.() || []).filter((r) => r && !manualIds.has(r.id));
    rules = [...manual, ...fromPacks];
    compiled = rules.map((rule, index) => {
      const pattern = rule.pattern;
      const previous = compiled[index];
      if (previous && previous.pattern === pattern && !previous.re?.lastIndex) {
        return { rule, pattern, re: previous.re };
      }
      let re = null;
      // ReDoS 防护(API-3)：不安全/无效正则一律不编译，该规则静默跳过（编辑器侧会提示）
      if (validatePattern(pattern).ok) {
        try {
          re = new RegExp(pattern, "g"); // 全局：一条消息里多个匹配(爆多种材料)都能逐个抓
        } catch (_e) {
          re = null;
        }
      }
      return { rule, pattern, re };
    });
    hasEnabledRules = compiled.some(({ rule, re }) => !!(rule.enabled && re));
  };
  compile();

  const ensureStat = (id) => {
    if (!Object.hasOwn(botInstance._monitorStats, id)) {
      botInstance._monitorStats[id] = { total: 0, count: 0, last: null, max: null, firstAt: null, lastAt: null };
    }
    return botInstance._monitorStats[id];
  };

  // 把一次匹配的值累计到某个统计桶（总桶，或某个分类键的桶）
  const applyVal = (bucket, rule, rawVal, val) => {
    bucket.count += 1;
    if (rule.numberMode) {
      if (val != null) {
        bucket.total += val;
        bucket.last = val;
        if (bucket.max == null || val > bucket.max) bucket.max = val;
      }
    } else if (rawVal != null) {
      bucket.last = rawVal;
    }
  };

  const onMessage = (jsonMsg) => {
    // 快路径：无启用规则、无扩展监听、无规则包聊天反应时，直接跳过 toString + 去色码正则
    if (!hasEnabledRules && !extension?.onMessage && !packRuntime.hasMessageWork?.()) return;
    let text;
    try {
      text = monitorText(jsonMsg.toString());
    } catch (_e) {
      return;
    }
    if (!text) return;
    const now = Date.now();
    let changed = false;
    let messageToken;
    if (extension?.onMessage?.(jsonMsg, text, now)) changed = true;
    if (packRuntime.onMessage?.(jsonMsg, text, now)) changed = true;
    for (const { rule, re } of compiled) {
      if (!rule.enabled || !re) continue;
      re.lastIndex = 0;
      let m;
      let hit = false;
      let guard = 0;
      try {
        // 全局迭代：一条消息里若爆了多种材料(各类型各数量)，每个匹配都各自计入；按分类键各自分桶
        while ((m = re.exec(text)) !== null) {
          hit = true;
          const st = ensureStat(rule.id);
          st.lastAt = now;
          if (st.firstAt == null) st.firstAt = now;
          const rawVal = m[rule.valueGroup || 1];
          const val = rule.numberMode ? parseNum(rawVal) : null;
          applyVal(st, rule, rawVal, val);
          // 按分类键(如物品名)细分：keyGroup 指定的捕获组作为键，各键各自累计
          let matchKey = "";
          if (rule.keyGroup) {
            const keyRaw = m[rule.keyGroup];
            const key = keyRaw != null ? String(keyRaw).trim() : null;
            if (key) {
              matchKey = key;
              if (!st.byKey) st.byKey = Object.create(null);
              // E8：键数上限——捕获组是任意聊天片段，长跑可无限造新键（无界内存）。
              // 满 500 后丢弃新键（已有键照常累计；UI 只展示 top30，无感）。
              // 注意不能用 continue 跳过——会绕过循环尾部的零宽/guard 守卫（非全局正则会死循环）。
              const stats = ensureMonitorKey(st.byKey, key, createKeyStats);
              if (stats) applyVal(stats, rule, rawVal, val);
            }
          }
          packRuntime.onRuleMatch?.(rule, {
            ruleId: rule.id, key: matchKey, rawVal, val, text, messageToken: messageToken ??= {},
          }, now);
          if (!re.global) break; // 非全局只处理一次
          if (m.index === re.lastIndex) re.lastIndex++; // 防零宽匹配死循环
          if (++guard > 500) break; // 安全上限
        }
      } catch (_e) {
        continue;
      }
      if (hit) changed = true;
    }
    if (changed) {
      dirty = true;
      schedulePush();
    }
  };
  bot.on("message", onMessage);

  const buildStatsPayload = () => {
    const out = {};
    const now = Date.now();
    for (const rule of rules) {
      const st = Object.hasOwn(botInstance._monitorStats, rule.id) ? botInstance._monitorStats[rule.id] : undefined;
      if (!st) {
        out[rule.id] = { count: 0, total: 0, last: null, max: null, perMin: 0 };
        continue;
      }
      const mins = st.firstAt ? Math.max(1 / 60, (now - st.firstAt) / 60000) : 0;
      const payload = {
        count: st.count,
        total: st.total,
        last: st.last,
        max: st.max,
        perMin: mins > 0 ? (rule.agg === "count" ? st.count / mins : st.total / mins) : 0,
      };
      if (st.byKey) {
        // 按 total(数字模式)/count 降序，取前 30 键，控制推送体积
        const byKeyOut = {};
        for (const key of topMonitorKeys(st.byKey)) {
          Object.defineProperty(byKeyOut, key, { value: st.byKey[key], enumerable: true, writable: true, configurable: true });
        }
        payload.byKey = byKeyOut;
      }
      out[rule.id] = payload;
    }
    packRuntime.enrich?.(out, now);
    extension?.enrich?.(out, now);
    return out;
  };

  let lastIncomePush = 0;
  const pushStats = () => {
    dirty = false;
    if (pushDebounce) {
      clearTimeout(pushDebounce);
      pushDebounce = null;
    }
    lastIncomePush = Date.now();
    const stats = buildStatsPayload();
    botInstance.io.to(botInstance._room).to("admin").emit(ServerEvents.MONITOR_STATS, {
      user: bot.username,
      ownerId: botInstance.config.ownerId,
      stats,
    });
    return stats;
  };

  // 按需节流推送（1.5s 合并窗）：有匹配才挂一次性定时器，无规则/无命中时零常驻 interval。
  // 仅当适配器显式声明 extension.periodic 时保留 10s 周期心跳。
  // MODB-11：无人观看时跳过「构造 payload + 广播」重活——统计照常累计，UI 回连后 getMonitor() 即拿最新值。
  let pushDebounce = null;
  const schedulePush = () => {
    if (pushDebounce) return;
    pushDebounce = setTimeout(() => {
      pushDebounce = null;
      if (dirty && botInstance.hasWatchers()) pushStats();
    }, 1500);
  };
  let periodicTimer = null;
  if (extension?.periodic) {
    periodicTimer = setInterval(() => {
      if ((dirty || Date.now() - lastIncomePush >= 10000) && botInstance.hasWatchers()) {
        pushStats();
      }
    }, 10000);
    botInstance.timers = botInstance.timers || [];
    botInstance.timers.push(periodicTimer);
  }

  // ===== 对外 API =====
  botInstance.getMonitor = () => ({ rules: rules.slice(), stats: buildStatsPayload() });

  const reloadRulePacksFn = () => {
    packRuntime.reload();
    compile();
    return { rules: rules.slice(), stats: pushStats() };
  };
  botInstance.reloadRulePacks = reloadRulePacksFn;

  botInstance.setMonitorRules = (input) => {
    const next = Array.isArray(input) ? input.filter((rule) => rule && !rule.sourcePackId) : [];
    const previous = botInstance.config.settings;
    const settings = botInstance.config.settings ??= {};
    const hadRules = Object.hasOwn(settings, "monitorRules");
    const previousRules = settings.monitorRules;
    settings.monitorRules = next;
    try {
      if (botInstance.saveConfig?.() === false) throw new Error("监听规则保存失败");
    } catch (error) {
      if (hadRules) settings.monitorRules = previousRules;
      else delete settings.monitorRules;
      if (!previous) botInstance.config.settings = previous;
      throw error;
    }
    botInstance._monitorRules = next;
    return reloadRulePacksFn();
  };

  botInstance.runRulePackAction = (packId, actionId) => packRuntime.runQuickAction(packId, actionId);

  botInstance.resetMonitorStats = () => {
    botInstance._monitorStats = Object.create(null);
    resetting = true;
    try {
      extension?.reset?.();
      packRuntime.reset();
      extension?.save?.();
    } finally {
      resetting = false;
    }
    return { rules: rules.slice(), stats: pushStats() };
  };

  // 测试匹配：给一条样例消息，返回是否命中 + 捕获值 + 解析后的数字
  botInstance.testMonitorRule = (pattern, valueGroup, numberMode, sample) => {
    const safe = validatePattern(pattern); // ReDoS 防护(API-3)：测试入口同样拦不安全正则
    if (!safe.ok) return { ok: false, error: safe.error };
    let re;
    try {
      re = new RegExp(pattern);
    } catch (e) {
      return { ok: false, error: `正则无效: ${e.message}` };
    }
    const text = stripColor(String(sample || "").slice(0, 1000));
    let m;
    try {
      m = re.exec(text);
    } catch (e) {
      return { ok: false, error: `匹配出错: ${e.message}` };
    }
    if (!m) return { ok: true, matched: false };
    const rawVal = m[valueGroup || 1];
    return { ok: true, matched: true, group: rawVal ?? null, value: numberMode ? parseNum(rawVal) : null };
  };

  botInstance.cleanupHooks = botInstance.cleanupHooks || [];
  botInstance.cleanupHooks.push(() => {
    if (closed) return;
    closed = true;
    if (botInstance.reloadRulePacks === reloadRulePacksFn) botInstance.reloadRulePacks = undefined;
    bot.removeListener("message", onMessage);
    if (pushDebounce) { clearTimeout(pushDebounce); pushDebounce = null; }
    if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null; }
    packRuntime.close();
    try {
      extension?.save?.();
    } finally {
      extension?.close?.();
    }
  });
};
