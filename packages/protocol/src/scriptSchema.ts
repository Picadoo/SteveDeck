/**
 * 统一脚本规范、静态校验（Lint）、录制步骤清洗与运行态快照契约。
 * 供 @mcbot/protocol、@mcbot/engine（脚本引擎/AI/规则包）与 @mcbot/ui（脚本工坊）共用，
 * 保持单一事实源并兼容 Node 18 --without-intl（无 \p{...} 正则、无 Intl 时区依赖）。
 */

export const SCRIPT_DO_TYPES = [
  // 基础
  "chat",
  "cmd",
  "whisper",
  "wait",
  "log",
  "note",
  "stop",
  // 移动 / 视角
  "goto",
  "goto_location",
  "goto_nearest",
  "return_home",
  "look",
  "look_at",
  "hold",
  "sneak",
  "jump",
  // 物品 / 方块
  "equip",
  "equip_best_weapon",
  "equip_best_tool",
  "drop",
  "drop_all",
  "deposit",
  "use_item",
  "swap_hands",
  "craft",
  "dig",
  "place",
  // 战斗 / 交互
  "attack",
  "interact",
  // GUI 菜单
  "wait_gui_item",
  "find_and_click_slot",
  "click_slot",
  "close_gui",
  "mod_key",
  "mod_click",
  "mod_refresh",
  "dragoncore_key",
  "dragoncore_wait_gui",
  // 等待
  "wait_chat",
  "wait_until",
  "wait_spawn",
  // 变量
  "set_var",
  "math_var",
  // 控制流
  "if",
  "repeat",
  "while",
  "break_if",
  "run_script",
] as const;

export const SCRIPT_TRIGGER_TYPES = [
  "manual",
  "interval",
  "schedule",
  "chat_match",
  "health_below",
  "food_below",
  "mob_nearby",
  "damage",
  "respawn",
  "player_nearby",
  "inventory_full",
] as const;

export type ScriptTriggerType = (typeof SCRIPT_TRIGGER_TYPES)[number];

export const RISKY_SCRIPT_DOS: readonly string[] = ["drop", "drop_all", "attack"];

export interface ScriptStep {
  do: string;
  [key: string]: unknown;
}

export interface ScriptLintIssue {
  severity: "error" | "warning" | "info";
  path: string;
  code: string;
  message: string;
  tag?: "risky";
}

export interface ScriptValidateContext {
  knownLocations?: string[];
  knownScripts?: string[];
}

export interface ScriptValidateResult {
  ok: boolean;
  issues: ScriptLintIssue[];
  unknownDos: string[];
  riskySteps: { path: string; do: string }[];
  stepCount: number;
}

export interface ScriptTraceEntry {
  path: string;
  action: string;
  status: "ok" | "error" | "skipped";
  at: number;
  durationMs?: number;
  detail?: string;
  loopIter?: number;
}

export interface ScriptRunSnapshot {
  name: string;
  status: "running" | "stopped" | "rejected";
  draft?: boolean;
  startedAt?: number;
  finishedAt?: number | null;
  path?: string;
  action?: string;
  loopIter?: number;
  error?: { path?: string; action?: string; message: string; time: string } | null;
  vars?: Record<string, unknown>;
  trace: ScriptTraceEntry[];
}

export interface OptimizeRecordedResult {
  steps: ScriptStep[];
  stats: {
    mergedWaits: number;
    insertedGuiWaits: number;
    collapsedEquips: number;
    droppedEdgeWaits: number;
  };
}

const DO_SET = new Set<string>(SCRIPT_DO_TYPES);
const TRIGGER_SET = new Set<string>(SCRIPT_TRIGGER_TYPES);
const RISKY_SET = new Set<string>(RISKY_SCRIPT_DOS);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_BLOCK_DOS = new Set(["if", "repeat", "while", "break_if", "run_script", "note"]);
const PACING_DOS = new Set([
  "wait",
  "wait_chat",
  "wait_until",
  "wait_gui_item",
  "wait_spawn",
  "goto",
  "goto_location",
  "goto_nearest",
  "return_home",
  "hold",
  "dig",
  "interact",
  "run_script",
]);
const VAR_OPS = new Set(["<", ">", "<=", ">=", "=", "==", "!="]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function hasForbiddenKey(node: unknown, seen = new Set<unknown>()): boolean {
  if (!node || typeof node !== "object") return false;
  if (seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) {
    return node.some((item) => hasForbiddenKey(item, seen));
  }
  for (const k of Object.keys(node as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
    if (hasForbiddenKey((node as Record<string, unknown>)[k], seen)) return true;
  }
  return false;
}

function textOf(v: unknown): string {
  return typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
}

function hasText(v: unknown): boolean {
  return textOf(v).length > 0;
}

function hasVarToken(v: unknown): boolean {
  return typeof v === "string" && (/\{\w+\}/.test(v) || /\$\{\w+\}/.test(v));
}

function isCoordValueValid(v: unknown): boolean {
  if (hasVarToken(v)) return true;
  if (v === undefined || v === null || v === "") return false;
  return Number.isFinite(Number(v));
}

function isValidAtom(atom: string): string | null {
  const s = atom.trim();
  if (!s) return "存在空条件片段";
  if (s === "always") return null;
  // 含脚本变量插值 {var} / ${var} 时放行，避免动态阈值被误报
  if (/\{\w+\}|\$\{\w+\}/.test(s)) return null;
  if (/^health\s*([<>]=?)\s*(\d+\.?\d*)$/.test(s)) return null;
  if (/^food\s*([<>]=?)\s*(\d+\.?\d*)$/.test(s)) return null;
  if (s === "inventory_full") return null;
  if (/^inventory_count\s+(.+?)\s*([<>]=?)\s*(\d+)$/.test(s)) return null;
  if (/^inventory_has\s+(.+)$/.test(s)) return null;
  if (s === "players_nearby" || s === "no_players_nearby") return null;
  if (/^holding\s+(.+)$/.test(s)) return null;
  if (s === "gui_open" || s === "gui_closed") return null;
  if (/^gui_slot_has\s+(\d+)\s+(.+)$/.test(s)) return null;
  if (/^gui_has\s+(.+)$/.test(s)) return null;
  if (s === "alive" || s === "dead") return null;
  const vm = s.match(/^var\s+(\w+)\s*([<>=!]+)\s*(.+)$/);
  if (vm && VAR_OPS.has(vm[2])) return null;
  return `未知条件语法：${s}`;
}

function checkBoolExpr(raw: string): string | null {
  const s = raw.trim();
  if (!s) return "存在空逻辑分支";

  let depth = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s[i];
    if (c === ")") depth++;
    else if (c === "(") depth--;
    else if (depth === 0 && c === "|" && s[i + 1] === "|") {
      const left = s.slice(0, i).trim();
      const right = s.slice(i + 2).trim();
      if (!left || !right) return "存在空的 || 逻辑分支";
      return checkBoolExpr(left) || checkBoolExpr(right);
    }
  }

  depth = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s[i];
    if (c === ")") depth++;
    else if (c === "(") depth--;
    else if (depth === 0 && c === "&" && s[i + 1] === "&") {
      const left = s.slice(0, i).trim();
      const right = s.slice(i + 2).trim();
      if (!left || !right) return "存在空的 && 逻辑分支";
      return checkBoolExpr(left) || checkBoolExpr(right);
    }
  }

  if (s.startsWith("!")) {
    const rest = s.slice(1).trim();
    if (!rest) return "! 后缺少条件表达式";
    return checkBoolExpr(rest);
  }

  if (s.startsWith("(") && s.endsWith(")")) {
    let d = 0;
    let balanced = true;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "(") d++;
      else if (s[i] === ")") d--;
      if (d === 0 && i < s.length - 1) {
        balanced = false;
        break;
      }
    }
    if (balanced) {
      const inner = s.slice(1, -1).trim();
      if (!inner) return "括号内条件为空";
      return checkBoolExpr(inner);
    }
  }

  return isValidAtom(s);
}

/**
 * 校验条件表达式语法（与引擎 scriptExpr.js + scriptCond.js 完全同源）。
 * 合法返回 null，非法返回中文错误说明。
 */
export function validateConditionSyntax(cond: string): string | null {
  const s = String(cond ?? "").trim();
  if (!s) return "条件表达式不能为空";

  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") {
      depth--;
      if (depth < 0) return "条件括号不配对（多余右括号）";
    }
  }
  if (depth !== 0) return "条件括号不配对（缺少右括号）";

  return checkBoolExpr(s);
}

/**
 * 对脚本做静态合法性与风险检查（协议层单一事实源）。
 * 前后端工坊、脚本保存校验、AI 生成/MCP 工具均可直接复用。
 */
export function validateBotScript(raw: unknown, ctx?: ScriptValidateContext): ScriptValidateResult {
  const issues: ScriptLintIssue[] = [];
  const unknownSet = new Set<string>();
  const riskySteps: { path: string; do: string }[] = [];

  if (!isPlainObject(raw)) {
    issues.push({ severity: "error", path: "root", code: "invalid_shape", message: "脚本必须是对象" });
    return { ok: false, issues, unknownDos: [], riskySteps: [], stepCount: 0 };
  }
  if (hasForbiddenKey(raw)) {
    issues.push({ severity: "error", path: "root", code: "forbidden_key", message: "脚本包含非法原型键名" });
    return { ok: false, issues, unknownDos: [], riskySteps: [], stepCount: 0 };
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) {
    issues.push({ severity: "error", path: "name", code: "empty_name", message: "脚本名称不能为空" });
  } else if (name.length > 80) {
    issues.push({ severity: "error", path: "name", code: "name_too_long", message: "脚本名称超过 80 字符上限" });
  } else if (FORBIDDEN_KEYS.has(name)) {
    issues.push({ severity: "error", path: "name", code: "forbidden_name", message: "脚本名称非法" });
  }

  if (raw.trigger !== undefined) {
    if (!isPlainObject(raw.trigger)) {
      issues.push({ severity: "error", path: "trigger", code: "invalid_trigger", message: "trigger 必须是对象" });
    } else {
      const trigType = raw.trigger.type === undefined ? "manual" : String(raw.trigger.type);
      if (!TRIGGER_SET.has(trigType)) {
        issues.push({
          severity: "error",
          path: "trigger.type",
          code: "unknown_trigger",
          message: `不支持的触发器类型：${trigType}`,
        });
      } else if (trigType === "schedule") {
        const val = textOf(raw.trigger.value ?? raw.trigger.time);
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(val)) {
          issues.push({
            severity: "warning",
            path: "trigger.value",
            code: "invalid_schedule",
            message: "定时触发时刻建议设为 HH:MM（如 08:00）",
          });
        }
      } else if (trigType === "interval") {
        const rawVal = raw.trigger.value ?? raw.trigger.seconds;
        const n = Number(rawVal);
        if (rawVal === undefined || rawVal === "" || !Number.isFinite(n) || n <= 0) {
          issues.push({
            severity: "warning",
            path: "trigger.value",
            code: "invalid_interval",
            message: "定时循环间隔应为大于 0 的秒数",
          });
        }
      } else if (trigType === "chat_match") {
        const val = textOf(raw.trigger.value ?? raw.trigger.pattern);
        if (!val) {
          issues.push({
            severity: "warning",
            path: "trigger.value",
            code: "empty_chat_match",
            message: "聊天匹配触发器缺少关键词",
          });
        }
      }
    }
  }

  if (raw.loopDelay !== undefined && raw.loopDelay !== "") {
    const ld = Number(raw.loopDelay);
    if (!Number.isFinite(ld) || ld < 0) {
      issues.push({
        severity: "warning",
        path: "loopDelay",
        code: "invalid_loop_delay",
        message: "循环间隔应为不小于 0 的秒数",
      });
    }
  }

  if (!Array.isArray(raw.steps)) {
    issues.push({ severity: "error", path: "steps", code: "missing_steps", message: "脚本缺少 steps 步骤数组" });
    return { ok: false, issues, unknownDos: [], riskySteps: [], stepCount: 0 };
  }

  const knownLocs = Array.isArray(ctx?.knownLocations) ? new Set(ctx.knownLocations.map((s) => String(s).trim()).filter(Boolean)) : null;
  const knownScripts = Array.isArray(ctx?.knownScripts) ? new Set(ctx.knownScripts.map((s) => String(s).trim()).filter(Boolean)) : null;

  let stepCount = 0;
  let hasAnyPacing = false;
  let exceededSteps = false;

  const checkCondField = (condRaw: unknown, path: string, required: boolean, label: string) => {
    const cond = textOf(condRaw);
    if (!cond) {
      if (required) {
        issues.push({ severity: "error", path, code: "missing_cond", message: `${label} 缺少条件表达式 cond` });
      }
      return;
    }
    const synErr = validateConditionSyntax(cond);
    if (synErr) {
      issues.push({ severity: "warning", path, code: "invalid_cond", message: `${label}：${synErr}` });
    }
  };

  const walk = (steps: unknown[], basePath: string, depth: number) => {
    if (depth > 10) {
      issues.push({
        severity: "error",
        path: basePath || "steps",
        code: "max_depth",
        message: "脚本控制块嵌套超过 10 层上限",
      });
      return;
    }
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      const path = basePath ? `${basePath}-${i}` : String(i);
      stepCount++;
      if (stepCount > 2000) {
        if (!exceededSteps) {
          exceededSteps = true;
          issues.push({
            severity: "error",
            path,
            code: "too_many_steps",
            message: "脚本总步数超过 2000 上限",
          });
        }
        return;
      }

      if (!isPlainObject(st)) {
        issues.push({ severity: "error", path, code: "invalid_step", message: "步骤必须是对象" });
        continue;
      }

      const doName = typeof st.do === "string" ? st.do.trim() : "";
      if (!doName) {
        issues.push({ severity: "error", path, code: "missing_do", message: "步骤缺少动作类型 do" });
        continue;
      }

      const isDisabled = st.disabled === true;
      if (!DO_SET.has(doName)) {
        if (isDisabled) {
          issues.push({
            severity: "warning",
            path,
            code: "unknown_do_disabled",
            message: `未知动作「${doName}」（已禁用跳过）`,
          });
        } else {
          unknownSet.add(doName);
          issues.push({
            severity: "error",
            path,
            code: "unknown_do",
            message: `不支持的动作类型：${doName}`,
          });
        }
        continue;
      }

      if (isDisabled) continue;

      if (PACING_DOS.has(doName)) hasAnyPacing = true;

      if (RISKY_SET.has(doName)) {
        riskySteps.push({ path, do: doName });
        issues.push({
          severity: "info",
          path,
          code: "risky_action",
          tag: "risky",
          message: `涉及丢弃或攻击操作（${doName}），请确认参数与保留范围`,
        });
      }

      if (!CONTROL_BLOCK_DOS.has(doName) && doName !== "wait_until" && hasText(st.cond)) {
        checkCondField(st.cond, `${path}.cond`, false, "执行条件");
      }

      switch (doName) {
        case "chat":
          if (!hasText(st.msg)) {
            issues.push({ severity: "warning", path, code: "empty_msg", message: "发送消息内容为空" });
          }
          break;
        case "cmd":
          if (!hasText(st.cmd) && !hasText(st.text)) {
            issues.push({ severity: "error", path, code: "missing_cmd", message: "执行命令缺少 cmd" });
          }
          break;
        case "whisper":
          if ((!hasText(st.player) && !hasText(st.target)) || !hasText(st.msg)) {
            issues.push({ severity: "warning", path, code: "missing_whisper", message: "私聊步骤缺少玩家名或消息" });
          }
          break;
        case "goto":
          if (!hasText(st.target) && (!isCoordValueValid(st.x) || !isCoordValueValid(st.y) || !isCoordValueValid(st.z))) {
            issues.push({ severity: "error", path, code: "invalid_goto", message: "走到坐标需要有效 X/Y/Z 坐标或目标" });
          }
          break;
        case "goto_location": {
          const loc = textOf(st.name) || textOf(st.location);
          if (!loc) {
            issues.push({ severity: "error", path, code: "missing_location", message: "前往地点缺少地点名" });
          } else if (knownLocs && !hasVarToken(loc) && !knownLocs.has(loc)) {
            issues.push({
              severity: "warning",
              path,
              code: "unknown_location",
              message: `引用的地点「${loc}」不在当前已保存地点中`,
            });
          }
          break;
        }
        case "deposit": {
          const loc = textOf(st.location);
          if (loc && knownLocs && !hasVarToken(loc) && !knownLocs.has(loc)) {
            issues.push({
              severity: "warning",
              path,
              code: "unknown_location",
              message: `仓库地点「${loc}」不在当前已保存地点中`,
            });
          }
          break;
        }
        case "dig":
          if (!hasText(st.block)) {
            issues.push({ severity: "error", path, code: "missing_block", message: "挖掘步骤缺少方块名 block" });
          }
          break;
        case "place":
          if ((!hasText(st.item) && !hasText(st.block)) || !isCoordValueValid(st.x) || !isCoordValueValid(st.y) || !isCoordValueValid(st.z)) {
            issues.push({ severity: "error", path, code: "invalid_place", message: "放置方块需要物品名与有效 X/Y/Z 坐标" });
          }
          break;
        case "craft":
          if (!hasText(st.item)) {
            issues.push({ severity: "error", path, code: "missing_item", message: "合成步骤缺少物品名" });
          }
          break;
        case "interact":
          if (!hasText(st.target) && !hasText(st.name)) {
            issues.push({ severity: "warning", path, code: "missing_target", message: "右键实体/NPC 缺少目标名称" });
          }
          break;
        case "wait_gui_item":
          if (!hasText(st.item)) {
            issues.push({ severity: "warning", path, code: "missing_gui_item", message: "等待界面物品缺少关键词" });
          }
          break;
        case "find_and_click_slot":
          if (!hasText(st.item)) {
            issues.push({ severity: "warning", path, code: "missing_gui_item", message: "界面找物品并点击缺少关键词" });
          }
          break;
        case "click_slot": {
          const slotNum = Number(st.slot);
          if (st.slot === undefined || st.slot === "" || (!hasVarToken(st.slot) && (!Number.isFinite(slotNum) || slotNum < 0))) {
            issues.push({ severity: "error", path, code: "invalid_slot", message: "点击槽位缺少有效的非负槽位号" });
          }
          break;
        }
        case "mod_click":
          if (!hasText(st.label) && !hasText(st.slotKey)) {
            issues.push({ severity: "error", path, code: "missing_mod_target", message: "模组点击需填按钮名称或槽位标识" });
          }
          break;
        case "dragoncore_key":
          if (!hasText(st.key)) {
            issues.push({ severity: "error", path, code: "missing_key", message: "龙核心按键缺少 key" });
          }
          break;
        case "dragoncore_wait_gui":
          if (!hasText(st.name)) {
            issues.push({ severity: "error", path, code: "missing_gui_name", message: "龙核心等待界面缺少配置名 name" });
          }
          break;
        case "wait_chat":
          if (!hasText(st.pattern) && !hasText(st.msg)) {
            issues.push({ severity: "warning", path, code: "missing_pattern", message: "等待聊天缺少匹配文本" });
          }
          break;
        case "wait_until":
          checkCondField(st.cond ?? st.condition, path, true, "wait_until");
          break;
        case "if":
          checkCondField(st.cond ?? st.condition, path, true, "if");
          if (Array.isArray(st.then)) walk(st.then, `${path}-then`, depth + 1);
          if (Array.isArray(st.else)) walk(st.else, `${path}-else`, depth + 1);
          break;
        case "while":
          checkCondField(st.cond ?? st.condition, path, true, "while");
          if (Array.isArray(st.steps)) walk(st.steps, `${path}-steps`, depth + 1);
          break;
        case "break_if":
          checkCondField(st.cond ?? st.condition, path, true, "break_if");
          break;
        case "repeat": {
          const times = Number(st.times);
          const sub = Array.isArray(st.steps) ? st.steps : [];
          if ((!Number.isFinite(times) || times <= 0) && sub.length === 0) {
            issues.push({ severity: "warning", path, code: "empty_infinite_repeat", message: "空的无限重复块会被引擎拦截" });
          }
          if (Array.isArray(st.steps)) walk(st.steps, `${path}-steps`, depth + 1);
          break;
        }
        case "set_var":
        case "math_var":
          if (!hasText(st.name) && !hasText(st.var)) {
            issues.push({ severity: "error", path, code: "missing_var_name", message: "变量操作缺少变量名" });
          }
          break;
        case "run_script": {
          const sn = textOf(st.name);
          if (!sn) {
            issues.push({ severity: "error", path, code: "missing_subscript", message: "调用子脚本缺少脚本名" });
          } else if (knownScripts && !hasVarToken(sn) && !knownScripts.has(sn)) {
            issues.push({
              severity: "warning",
              path,
              code: "unknown_subscript",
              message: `引用的子脚本「${sn}」不在当前脚本库中`,
            });
          }
          break;
        }
        default:
          break;
      }
    }
  };

  walk(raw.steps, "", 0);

  if (raw.loop === true && !(Number(raw.loopDelay) > 0) && stepCount > 0 && !hasAnyPacing) {
    issues.push({
      severity: "warning",
      path: "loop",
      code: "tight_loop",
      message: "已开启循环但未设置循环间隔且缺少等待/移动步骤，可能导致高频空转",
    });
  }

  return {
    ok: !issues.some((x) => x.severity === "error"),
    issues,
    unknownDos: [...unknownSet],
    riskySteps,
    stepCount,
  };
}

const GUI_OPEN_OR_CLICK_DOS = new Set([
  "use_item",
  "cmd",
  "interact",
  "find_and_click_slot",
  "click_slot",
  "mod_key",
  "mod_click",
]);

function isPureWait(st: ScriptStep | undefined): boolean {
  return !!st && st.do === "wait" && st.disabled !== true && !st.cond;
}

function waitSecOf(st: ScriptStep): number {
  return Math.max(0, Number(st.s ?? st.seconds) || 0);
}

/**
 * 清洗录制出来的原始步骤（纯函数，无副作用）：
 * 1. 合并相邻纯 wait 并上限 30s
 * 2. 去掉首尾冗余纯 wait
 * 3. 折叠连续相同物品的 equip
 * 4. 把「打开菜单/点击 → wait → find_and_click_slot」中的死等 wait 转为自适应 wait_gui_item
 */
export function optimizeRecordedSteps(rawSteps: ScriptStep[]): OptimizeRecordedResult {
  const stats = {
    mergedWaits: 0,
    insertedGuiWaits: 0,
    collapsedEquips: 0,
    droppedEdgeWaits: 0,
  };
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return { steps: [], stats };
  }

  const pass1: ScriptStep[] = [];
  for (const src of rawSteps) {
    if (!src || typeof src !== "object") continue;
    const st: ScriptStep = { ...src };
    const prev = pass1[pass1.length - 1];
    if (isPureWait(st) && prev && isPureWait(prev)) {
      const merged = Math.round(Math.min(30, waitSecOf(prev) + waitSecOf(st)) * 10) / 10;
      pass1[pass1.length - 1] = { do: "wait", s: merged };
      stats.mergedWaits++;
      continue;
    }
    if (
      st.do === "equip" &&
      st.disabled !== true &&
      !st.cond &&
      prev?.do === "equip" &&
      prev.disabled !== true &&
      !prev.cond &&
      textOf(st.item) !== "" &&
      textOf(st.item) === textOf(prev.item) &&
      textOf(st.dest || "hand") === textOf(prev.dest || "hand")
    ) {
      stats.collapsedEquips++;
      continue;
    }
    pass1.push(st);
  }

  while (pass1.length > 0 && isPureWait(pass1[0])) {
    pass1.shift();
    stats.droppedEdgeWaits++;
  }
  while (pass1.length > 0 && isPureWait(pass1[pass1.length - 1])) {
    pass1.pop();
    stats.droppedEdgeWaits++;
  }

  const pass2: ScriptStep[] = [];
  for (let i = 0; i < pass1.length; i++) {
    const cur = pass1[i];
    const prev = pass2[pass2.length - 1];
    const next = pass1[i + 1];
    if (
      isPureWait(cur) &&
      prev &&
      prev.disabled !== true &&
      GUI_OPEN_OR_CLICK_DOS.has(prev.do) &&
      next &&
      next.disabled !== true &&
      next.do === "find_and_click_slot" &&
      textOf(next.item) !== ""
    ) {
      const targetItem = textOf(next.item);
      const waitGui: ScriptStep = {
        do: "wait_gui_item",
        item: targetItem,
        timeout: Math.max(8, Math.ceil(waitSecOf(cur)) + 5),
      };
      if (next.matchLore === true || next.matchLore === "true") {
        waitGui.matchLore = true;
      }
      pass2.push(waitGui);
      stats.insertedGuiWaits++;
      continue;
    }
    pass2.push(cur);
  }

  return { steps: pass2, stats };
}
