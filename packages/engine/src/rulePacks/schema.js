// 通用服务器规则包 / 玩法包校验与 host 通配符匹配：
// 全声明式 JSON（无 eval / 无任意 JS 执行），所有正则过 ReDoS 防护、所有指令过安全过滤。
const { SCRIPT_DO_TYPES } = require("@mcbot/protocol");
const { validatePattern } = require("../utils/safePattern");
const { isChatBlocked } = require("../utils/chatSafety");

const MAX_RULE_PACK_BYTES = 512 * 1024;
const FORBIDDEN_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
]);
const VALID_AGGS = new Set(["sum", "count", "last", "max", "rate"]);
const VALID_MODULES = new Set([
  "combat",
  "fishing",
  "automine",
  "auto_farm",
  "mob_hunter",
  "trash_cleaner",
  "follow",
  "auto_use",
  "auto_chat",
  "player_watch",
]);
const VALID_DO_SET = new Set(Array.isArray(SCRIPT_DO_TYPES) ? SCRIPT_DO_TYPES : []);
const DRAGONCORE_PROTOCOL = "dragoncore-2.4.71-mc1.12";

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function hasForbiddenKey(node, seen = new Set()) {
  if (!node || typeof node !== "object") return false;
  if (seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) {
    return node.some((item) => hasForbiddenKey(item, seen));
  }
  for (const k of Object.keys(node)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
    if (hasForbiddenKey(node[k], seen)) return true;
  }
  return false;
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function validateSafeRegex(raw, fieldName, allowUsernamePlaceholder = false) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: `${fieldName} 不能为空` };
  }
  if (raw.length > 220) {
    return { ok: false, error: `${fieldName} 过长` };
  }
  const normalized = allowUsernamePlaceholder ? raw.replace(/\{username\}/g, "player") : raw;
  const check = validatePattern(normalized);
  if (!check.ok) {
    return { ok: false, error: `${fieldName}: ${check.error}` };
  }
  return { ok: true, pattern: raw };
}

function validateSafeCommand(raw, fieldName) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: `${fieldName} 不能为空` };
  }
  const cmd = raw.trim();
  if (cmd.length > 256) return { ok: false, error: `${fieldName} 过长(>256)` };
  for (let i = 0; i < cmd.length; i++) {
    const code = cmd.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return { ok: false, error: `${fieldName} 含非法控制字符` };
  }
  const checkTarget = cmd.replace(/\{[A-Za-z0-9_.-]+\}/g, "player");
  if (isChatBlocked(checkTarget)) {
    return { ok: false, error: `${fieldName} 被安全过滤拦截` };
  }
  return { ok: true, command: cmd };
}

/** 线性时间 `*` 通配符匹配（合并连续 `*`，双指针回溯无正则指数开销）。 */
function globMatch(pattern, text) {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === "*") {
      while (pi < pattern.length && pattern[pi] === "*") pi++;
      if (pi === pattern.length) return true;
      starIdx = pi;
      matchIdx = ti;
    } else if (pi < pattern.length && pattern[pi] === text[ti]) {
      pi++;
      ti++;
    } else if (starIdx !== -1) {
      pi = starIdx;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

/**
 * 匹配机器人目标服务器地址（支持 * 通配符，大小写不敏感）。
 * 同时匹配 host 与 `${host}:${port}`；未传 port 时默认 25565。
 */
function matchRulePackHost(patterns, host, port = 25565) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const h = String(host || "").trim().toLowerCase();
  if (!h) return false;
  const p = Number(port) || 25565;
  const hp = `${h}:${p}`;
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const pat = raw.trim().toLowerCase();
    if (!pat) continue;
    if (globMatch(pat, h) || globMatch(pat, hp)) return true;
  }
  return false;
}

/**
 * 校验并规范化一份 JSON 规则包；返回纯 JSON 结构（不留原始引用）。
 */
function validateRulePack(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "规则包必须是 JSON 对象" };
  }
  if (hasForbiddenKey(raw)) {
    return { ok: false, error: "规则包包含非法原型键名" };
  }
  let serialized;
  try {
    serialized = JSON.stringify(raw);
  } catch (e) {
    return { ok: false, error: `规则包无法序列化为 JSON: ${e.message}` };
  }
  if (serialized.length > MAX_RULE_PACK_BYTES) {
    return { ok: false, error: "规则包体积超过 512 KB 上限" };
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || FORBIDDEN_KEYS.has(id)) {
    return { ok: false, error: "规则包 id 需为 1-64 位字母/数字/下划线/短横线" };
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 80) {
    return { ok: false, error: "规则包 name 必填且不超过 80 字" };
  }

  const pack = {
    schemaVersion: 1,
    id,
    name,
  };
  if (typeof raw.description === "string" && raw.description.trim()) {
    pack.description = raw.description.trim().slice(0, 400);
  }
  if (typeof raw.author === "string" && raw.author.trim()) {
    pack.author = raw.author.trim().slice(0, 64);
  }

  // matchHost
  if (raw.matchHost !== undefined) {
    if (!Array.isArray(raw.matchHost) || raw.matchHost.length > 32) {
      return { ok: false, error: "matchHost 需为不超过 32 项的字符串数组" };
    }
    const hosts = [];
    for (const h of raw.matchHost) {
      if (typeof h !== "string" || !h.trim() || h.trim().length > 120) {
        return { ok: false, error: "matchHost 包含无效地址项" };
      }
      hosts.push(h.trim());
    }
    if (hosts.length) pack.matchHost = hosts;
  }

  // monitorRules
  if (raw.monitorRules !== undefined) {
    if (!Array.isArray(raw.monitorRules) || raw.monitorRules.length > 50) {
      return { ok: false, error: "monitorRules 需为不超过 50 条的数组" };
    }
    const rules = [];
    for (let i = 0; i < raw.monitorRules.length; i++) {
      const r = raw.monitorRules[i];
      if (!isPlainObject(r)) return { ok: false, error: `monitorRules[${i}] 无效` };
      const rid = typeof r.id === "string" ? r.id.trim() : "";
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(rid) || FORBIDDEN_KEYS.has(rid)) {
        return { ok: false, error: `monitorRules[${i}].id 无效` };
      }
      const label = typeof r.label === "string" ? r.label.trim() : "";
      if (!label || label.length > 60) {
        return { ok: false, error: `monitorRules[${i}].label 无效` };
      }
      const reCheck = validateSafeRegex(r.pattern, `monitorRules[${i}].pattern`, true);
      if (!reCheck.ok) return reCheck;
      const agg = r.agg === undefined ? "sum" : String(r.agg);
      if (!VALID_AGGS.has(agg)) {
        return { ok: false, error: `monitorRules[${i}].agg 未知: ${agg}` };
      }
      const ruleObj = {
        id: rid,
        label,
        enabled: r.enabled !== false,
        pattern: reCheck.pattern,
        valueGroup: r.valueGroup !== undefined ? Math.max(1, Math.floor(Number(r.valueGroup) || 1)) : 1,
        numberMode: r.numberMode !== false,
        agg,
      };
      if (r.keyGroup !== undefined && Number(r.keyGroup) >= 1) {
        ruleObj.keyGroup = Math.floor(Number(r.keyGroup));
      }
      if (r.persist) ruleObj.persist = true;
      rules.push(ruleObj);
    }
    if (rules.length) pack.monitorRules = rules;
  }

  // classify（兼容对象简写或数组）
  if (raw.classify !== undefined) {
    const rawList = Array.isArray(raw.classify) ? raw.classify : isPlainObject(raw.classify) ? [raw.classify] : null;
    if (!rawList || rawList.length > 10) {
      return { ok: false, error: "classify 需为对象或不超过 10 项的数组" };
    }
    const list = [];
    for (let i = 0; i < rawList.length; i++) {
      const c = rawList[i];
      if (!isPlainObject(c)) return { ok: false, error: `classify[${i}] 无效` };
      const ruleId = typeof c.ruleId === "string" ? c.ruleId.trim() : "";
      if (!ruleId || ruleId.length > 64 || FORBIDDEN_KEYS.has(ruleId)) {
        return { ok: false, error: `classify[${i}].ruleId 无效` };
      }
      if (!Array.isArray(c.buckets) || c.buckets.length === 0 || c.buckets.length > 16) {
        return { ok: false, error: `classify[${i}].buckets 需包含 1-16 个分桶` };
      }
      const defBucket =
        typeof c.defaultBucket === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(c.defaultBucket.trim()) && !FORBIDDEN_KEYS.has(c.defaultBucket.trim())
          ? c.defaultBucket.trim()
          : "other";
      const out = {
        ruleId,
        defaultBucket: defBucket,
        defaultLabel:
          typeof c.defaultLabel === "string" && c.defaultLabel.trim()
            ? c.defaultLabel.trim().slice(0, 32)
            : "其他",
        buckets: [],
      };
      if (c.escapeRegex !== undefined) {
        const esc = validateSafeRegex(c.escapeRegex, `classify[${i}].escapeRegex`, true);
        if (!esc.ok) return esc;
        out.escapeRegex = esc.pattern;
      }
      for (let j = 0; j < c.buckets.length; j++) {
        const b = c.buckets[j];
        if (!isPlainObject(b)) return { ok: false, error: `classify[${i}].buckets[${j}] 无效` };
        const key = typeof b.key === "string" ? b.key.trim() : "";
        const label = typeof b.label === "string" ? b.label.trim() : "";
        if (!/^[a-zA-Z0-9_-]{1,32}$/.test(key) || FORBIDDEN_KEYS.has(key) || !label || label.length > 32) {
          return { ok: false, error: `classify[${i}].buckets[${j}] key/label 无效` };
        }
        const bOut = { key, label };
        if (b.when !== undefined) {
          if (!isPlainObject(b.when)) return { ok: false, error: `classify[${i}].buckets[${j}].when 无效` };
          const wOut = {};
          for (const rk of ["itemRegex", "windowTitleRegex", "lineRegex"]) {
            if (b.when[rk] !== undefined && b.when[rk] !== "") {
              const rc = validateSafeRegex(b.when[rk], `classify[${i}].buckets[${j}].when.${rk}`, true);
              if (!rc.ok) return rc;
              wOut[rk] = rc.pattern;
            }
          }
          if (typeof b.when.fishingActive === "boolean") wOut.fishingActive = b.when.fishingActive;
          if (b.when.recentBiteSec !== undefined) {
            wOut.recentBiteSec = clampNum(b.when.recentBiteSec, 0, 300, 0);
          }
          bOut.when = wOut;
        }
        out.buckets.push(bOut);
      }
      list.push(out);
    }
    if (list.length) pack.classify = list;
  }

  // pricing
  if (raw.pricing !== undefined) {
    if (!isPlainObject(raw.pricing)) return { ok: false, error: "pricing 需为对象" };
    const pr = {};
    if (typeof raw.pricing.unit === "string" && raw.pricing.unit.trim()) {
      pr.unit = raw.pricing.unit.trim().slice(0, 24);
    }
    if (typeof raw.pricing.ruleId === "string" && raw.pricing.ruleId.trim()) {
      pr.ruleId = raw.pricing.ruleId.trim().slice(0, 64);
    }
    if (typeof raw.pricing.bucketKey === "string" && raw.pricing.bucketKey.trim()) {
      pr.bucketKey = raw.pricing.bucketKey.trim().slice(0, 32);
    }
    if (raw.pricing.prices !== undefined) {
      if (!isPlainObject(raw.pricing.prices)) return { ok: false, error: "pricing.prices 需为键值对象" };
      const entries = Object.entries(raw.pricing.prices);
      if (entries.length > 500) return { ok: false, error: "pricing.prices 最多 500 条" };
      pr.prices = {};
      for (const [k, v] of entries) {
        const key = String(k || "").trim();
        const num = Number(v);
        if (!key || key.length > 120 || !Number.isFinite(num) || num < 0) {
          return { ok: false, error: `pricing.prices[${key}] 价格无效` };
        }
        pr.prices[key] = num;
      }
    }
    if (raw.pricing.regexPrices !== undefined) {
      if (!Array.isArray(raw.pricing.regexPrices) || raw.pricing.regexPrices.length > 64) {
        return { ok: false, error: "pricing.regexPrices 需为不超过 64 项的数组" };
      }
      pr.regexPrices = [];
      for (let i = 0; i < raw.pricing.regexPrices.length; i++) {
        const rp = raw.pricing.regexPrices[i];
        if (!isPlainObject(rp)) return { ok: false, error: `pricing.regexPrices[${i}] 无效` };
        const rc = validateSafeRegex(rp.pattern, `pricing.regexPrices[${i}].pattern`, false);
        if (!rc.ok) return rc;
        const price = Number(rp.price);
        if (!Number.isFinite(price) || price < 0) {
          return { ok: false, error: `pricing.regexPrices[${i}].price 无效` };
        }
        pr.regexPrices.push({ pattern: rc.pattern, price });
      }
    }
    pack.pricing = pr;
  }

  // logViews
  if (raw.logViews !== undefined) {
    if (!Array.isArray(raw.logViews) || raw.logViews.length > 16) {
      return { ok: false, error: "logViews 需为不超过 16 项的数组" };
    }
    const views = [];
    for (let i = 0; i < raw.logViews.length; i++) {
      const lv = raw.logViews[i];
      if (!isPlainObject(lv)) return { ok: false, error: `logViews[${i}] 无效` };
      const vid = typeof lv.id === "string" ? lv.id.trim() : "";
      const vlabel = typeof lv.label === "string" ? lv.label.trim() : "";
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(vid) || FORBIDDEN_KEYS.has(vid) || !vlabel || vlabel.length > 32) {
        return { ok: false, error: `logViews[${i}] id/label 无效` };
      }
      const vOut = {
        id: vid,
        label: vlabel,
        keepErrors: lv.keepErrors !== false,
        dedupe: !!lv.dedupe,
      };
      for (const listKey of ["include", "exclude"]) {
        if (lv[listKey] !== undefined) {
          if (!Array.isArray(lv[listKey]) || lv[listKey].length > 32) {
            return { ok: false, error: `logViews[${i}].${listKey} 最多 32 条` };
          }
          const arr = [];
          for (let j = 0; j < lv[listKey].length; j++) {
            const rc = validateSafeRegex(lv[listKey][j], `logViews[${i}].${listKey}[${j}]`, true);
            if (!rc.ok) return rc;
            arr.push(rc.pattern);
          }
          if (arr.length) vOut[listKey] = arr;
        }
      }
      if (lv.rewrite !== undefined) {
        if (!Array.isArray(lv.rewrite) || lv.rewrite.length > 32) {
          return { ok: false, error: `logViews[${i}].rewrite 最多 32 条` };
        }
        const rw = [];
        for (let j = 0; j < lv.rewrite.length; j++) {
          const item = lv.rewrite[j];
          if (!isPlainObject(item)) return { ok: false, error: `logViews[${i}].rewrite[${j}] 无效` };
          const rc = validateSafeRegex(item.match, `logViews[${i}].rewrite[${j}].match`, true);
          if (!rc.ok) return rc;
          if (typeof item.to !== "string" || item.to.length > 200) {
            return { ok: false, error: `logViews[${i}].rewrite[${j}].to 无效` };
          }
          rw.push({ match: rc.pattern, to: item.to });
        }
        if (rw.length) vOut.rewrite = rw;
      }
      views.push(vOut);
    }
    if (views.length) pack.logViews = views;
  }

  // reactions
  if (raw.reactions !== undefined) {
    if (!Array.isArray(raw.reactions) || raw.reactions.length > 50) {
      return { ok: false, error: "reactions 需为不超过 50 条的数组" };
    }
    const reactions = [];
    for (let i = 0; i < raw.reactions.length; i++) {
      const rx = raw.reactions[i];
      if (!isPlainObject(rx)) return { ok: false, error: `reactions[${i}] 无效` };
      const rid = typeof rx.id === "string" ? rx.id.trim() : "";
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(rid) || FORBIDDEN_KEYS.has(rid)) {
        return { ok: false, error: `reactions[${i}].id 无效` };
      }
      const label = typeof rx.label === "string" && rx.label.trim() ? rx.label.trim().slice(0, 60) : rid;
      if (!isPlainObject(rx.trigger)) return { ok: false, error: `reactions[${i}].trigger 必填` };
      let trigger;
      if (rx.trigger.type === "chat_regex") {
        const rc = validateSafeRegex(rx.trigger.pattern, `reactions[${i}].trigger.pattern`, true);
        if (!rc.ok) return rc;
        trigger = { type: "chat_regex", pattern: rc.pattern };
      } else if (rx.trigger.type === "rule_hit") {
        const ruleId = typeof rx.trigger.ruleId === "string" ? rx.trigger.ruleId.trim() : "";
        if (!ruleId || ruleId.length > 64 || FORBIDDEN_KEYS.has(ruleId)) {
          return { ok: false, error: `reactions[${i}].trigger.ruleId 无效` };
        }
        trigger = {
          type: "rule_hit",
          ruleId,
          everyCount: Math.floor(clampNum(rx.trigger.everyCount, 1, 100000, 1)),
        };
        if (typeof rx.trigger.bucketKey === "string" && rx.trigger.bucketKey.trim()) {
          const bk = rx.trigger.bucketKey.trim().slice(0, 32);
          if (FORBIDDEN_KEYS.has(bk)) return { ok: false, error: `reactions[${i}].trigger.bucketKey 无效` };
          trigger.bucketKey = bk;
        }
      } else if (rx.trigger.type === "idle_zero") {
        const ruleId = typeof rx.trigger.ruleId === "string" ? rx.trigger.ruleId.trim() : "";
        if (!ruleId || ruleId.length > 64 || FORBIDDEN_KEYS.has(ruleId)) {
          return { ok: false, error: `reactions[${i}].trigger.ruleId 无效` };
        }
        trigger = {
          type: "idle_zero",
          ruleId,
          minutes: clampNum(rx.trigger.minutes, 1, 1440, 10),
        };
      } else {
        return { ok: false, error: `reactions[${i}].trigger.type 不支持` };
      }

      if (!isPlainObject(rx.action)) return { ok: false, error: `reactions[${i}].action 必填` };
      let action;
      if (rx.action.type === "cmd") {
        const cc = validateSafeCommand(rx.action.command, `reactions[${i}].action.command`);
        if (!cc.ok) return cc;
        action = { type: "cmd", command: cc.command };
      } else if (rx.action.type === "run_script") {
        const script = typeof rx.action.script === "string" ? rx.action.script.trim() : "";
        if (!script || script.length > 80 || FORBIDDEN_KEYS.has(script)) {
          return { ok: false, error: `reactions[${i}].action.script 无效` };
        }
        action = { type: "run_script", script };
      } else if (rx.action.type === "toggle_module") {
        const mod = typeof rx.action.module === "string" ? rx.action.module.trim() : "";
        if (!VALID_MODULES.has(mod)) {
          return { ok: false, error: `reactions[${i}].action.module 不支持: ${mod}` };
        }
        action = { type: "toggle_module", module: mod, active: !!rx.action.active };
      } else if (rx.action.type === "notify") {
        const message = typeof rx.action.message === "string" ? rx.action.message.trim() : "";
        if (!message || message.length > 500) {
          return { ok: false, error: `reactions[${i}].action.message 需为 1-500 字` };
        }
        action = { type: "notify", message };
      } else {
        return { ok: false, error: `reactions[${i}].action.type 不支持` };
      }

      reactions.push({
        id: rid,
        label,
        enabled: rx.enabled !== false,
        cooldownSec: Math.round(clampNum(rx.cooldownSec, 3, 86400, 30)),
        trigger,
        action,
      });
    }
    if (reactions.length) pack.reactions = reactions;
  }

  // scripts
  if (raw.scripts !== undefined) {
    if (!Array.isArray(raw.scripts) || raw.scripts.length > 30) {
      return { ok: false, error: "scripts 需为不超过 30 个的数组" };
    }
    const scripts = [];
    for (let i = 0; i < raw.scripts.length; i++) {
      const s = raw.scripts[i];
      if (!isPlainObject(s)) return { ok: false, error: `scripts[${i}] 无效` };
      const sname = typeof s.name === "string" ? s.name.trim() : "";
      if (!sname || sname.length > 80 || FORBIDDEN_KEYS.has(sname)) {
        return { ok: false, error: `scripts[${i}].name 无效` };
      }
      if (!Array.isArray(s.steps) || s.steps.length === 0 || s.steps.length > 2000) {
        return { ok: false, error: `scripts[${i}].steps 需包含 1-2000 步` };
      }
      for (let j = 0; j < s.steps.length; j++) {
        const st = s.steps[j];
        if (!isPlainObject(st) || typeof st.do !== "string" || !VALID_DO_SET.has(st.do)) {
          return { ok: false, error: `scripts[${i}].steps[${j}].do 无效或不受支持` };
        }
      }
      scripts.push({
        name: sname,
        loop: !!s.loop,
        ...(s.loopDelay !== undefined ? { loopDelay: clampNum(s.loopDelay, 0, 86400, 0) } : {}),
        ...(isPlainObject(s.trigger) ? { trigger: s.trigger } : {}),
        ...(typeof s.server === "string" && s.server.trim() ? { server: s.server.trim().slice(0, 120) } : {}),
        ...(typeof s.category === "string" && s.category.trim() ? { category: s.category.trim().slice(0, 40) } : {}),
        steps: s.steps,
      });
    }
    if (scripts.length) pack.scripts = scripts;
  }

  // quickActions
  if (raw.quickActions !== undefined) {
    if (!Array.isArray(raw.quickActions) || raw.quickActions.length > 32) {
      return { ok: false, error: "quickActions 需为不超过 32 项的数组" };
    }
    const qas = [];
    for (let i = 0; i < raw.quickActions.length; i++) {
      const q = raw.quickActions[i];
      if (!isPlainObject(q)) return { ok: false, error: `quickActions[${i}] 无效` };
      const qid = typeof q.id === "string" ? q.id.trim() : "";
      const qlabel = typeof q.label === "string" ? q.label.trim() : "";
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(qid) || FORBIDDEN_KEYS.has(qid) || !qlabel || qlabel.length > 32) {
        return { ok: false, error: `quickActions[${i}] id/label 无效` };
      }
      if (q.kind === "cmd") {
        const cc = validateSafeCommand(q.command, `quickActions[${i}].command`);
        if (!cc.ok) return cc;
        qas.push({ id: qid, label: qlabel, kind: "cmd", command: cc.command });
      } else if (q.kind === "script") {
        const sn = typeof q.script === "string" ? q.script.trim() : "";
        if (!sn || sn.length > 80 || FORBIDDEN_KEYS.has(sn)) {
          return { ok: false, error: `quickActions[${i}].script 无效` };
        }
        qas.push({ id: qid, label: qlabel, kind: "script", script: sn });
      } else if (q.kind === "mod_key") {
        const provider = q.provider === "vexview" ? "vexview" : "dragoncore";
        const key = typeof q.key === "string" ? q.key.trim().toUpperCase() : "";
        if (!/^[A-Z0-9_-]{1,32}$/.test(key)) {
          return { ok: false, error: `quickActions[${i}].key 无效` };
        }
        qas.push({ id: qid, label: qlabel, kind: "mod_key", provider, key });
      } else {
        return { ok: false, error: `quickActions[${i}].kind 不支持` };
      }
    }
    if (qas.length) pack.quickActions = qas;
  }

  // modMenu
  if (raw.modMenu !== undefined) {
    if (!isPlainObject(raw.modMenu)) return { ok: false, error: "modMenu 需为对象" };
    const mm = raw.modMenu;
    if (mm.protocol !== undefined && mm.protocol !== DRAGONCORE_PROTOCOL) {
      return { ok: false, error: `尚未适配该龙核心协议版本: ${mm.protocol}` };
    }
    const modMenu = {
      enabled: mm.enabled !== false,
      protocol: DRAGONCORE_PROTOCOL,
    };
    if (typeof mm.vexVersion === "string" && mm.vexVersion.trim()) {
      modMenu.vexVersion = mm.vexVersion.trim().slice(0, 32);
    }
    if (mm.keys !== undefined) {
      if (!Array.isArray(mm.keys) || mm.keys.length > 64) {
        return { ok: false, error: "modMenu.keys 需为不超过 64 项的数组" };
      }
      const keys = [];
      for (const k of mm.keys) {
        const kn = typeof k === "string" ? k.trim().toUpperCase() : "";
        if (!/^[A-Z0-9_-]{1,32}$/.test(kn)) return { ok: false, error: `modMenu 按键无效: ${k}` };
        if (!keys.includes(kn)) keys.push(kn);
      }
      modMenu.keys = keys;
    }
    if (isPlainObject(mm.forcedKeyProviders)) {
      const fkp = {};
      for (const [k, v] of Object.entries(mm.forcedKeyProviders).slice(0, 64)) {
        const kn = k.trim().toUpperCase();
        if (/^[A-Z0-9_-]{1,32}$/.test(kn) && (v === "dragoncore" || v === "vexview")) {
          fkp[kn] = v;
        }
      }
      if (Object.keys(fkp).length) modMenu.forcedKeyProviders = fkp;
    }
    if (isPlainObject(mm.submenu) && typeof mm.submenu.alias === "string" && typeof mm.submenu.key === "string") {
      modMenu.submenu = {
        alias: mm.submenu.alias.trim().toUpperCase().slice(0, 32),
        key: mm.submenu.key.trim().toUpperCase().slice(0, 32),
        ...(typeof mm.submenu.label === "string" ? { label: mm.submenu.label.trim().slice(0, 32) } : {}),
        ...(typeof mm.submenu.texture === "string" ? { texture: mm.submenu.texture.trim().slice(0, 128) } : {}),
      };
    }
    for (const dictKey of ["menuTitles", "textureLabels"]) {
      if (isPlainObject(mm[dictKey])) {
        const entries = Object.entries(mm[dictKey]);
        if (entries.length > 128) return { ok: false, error: `modMenu.${dictKey} 最多 128 条` };
        const dict = {};
        for (const [k, v] of entries) {
          if (typeof v === "string" && k.length <= 128 && v.length <= 128) dict[k] = v;
        }
        if (Object.keys(dict).length) modMenu[dictKey] = dict;
      }
    }
    pack.modMenu = modMenu;
  }

  return { ok: true, pack };
}

module.exports = {
  MAX_RULE_PACK_BYTES,
  FORBIDDEN_KEYS,
  matchRulePackHost,
  validateRulePack,
};
