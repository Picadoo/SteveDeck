import { SCRIPT_DO_TYPES, validateBotScript, type BotScript } from "@mcbot/protocol";
import { botManager } from "../botManager";
import type { BotInstance } from "../types/botInstance";
import { AiError, safeText } from "./safety";

const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
const knownActions = new Set<string>(SCRIPT_DO_TYPES);

export function scriptKey(value: unknown): string {
  if (typeof value !== "string" || value.length > 120 || !value.trim() || forbiddenKeys.has(value.trim())) return "";
  return value;
}

function checkStructure(value: unknown, depth = 0): void {
  if (!value || typeof value !== "object") return;
  if (depth > 32) throw new AiError("脚本数据嵌套过深");
  for (const key of Object.keys(value)) {
    if (forbiddenKeys.has(key)) throw new AiError("脚本包含非法原型键名");
    checkStructure((value as Record<string, unknown>)[key], depth + 1);
  }
}

function inspectSteps(steps: unknown, budget: { left: number }, depth = 0): boolean {
  if (!Array.isArray(steps)) throw new AiError("脚本步骤必须是数组");
  if (depth > 10) throw new AiError("脚本控制块嵌套超过 10 层上限");
  budget.left -= steps.length;
  if (budget.left < 0) throw new AiError("脚本总步数超过 2000 上限");
  let executable = false;
  for (const step of steps) {
    if (!step || typeof step.do !== "string" || !step.do.trim() || step.do !== step.do.trim()) {
      throw new AiError("脚本步骤格式不正确（每步需含有效 do 字段）");
    }
    const children = step.steps !== undefined && inspectSteps(step.steps, budget, depth + 1);
    const yes = step.then !== undefined && inspectSteps(step.then, budget, depth + 1);
    const no = step.else !== undefined && inspectSteps(step.else, budget, depth + 1);
    if (step.disabled || step.do === "note" || !knownActions.has(step.do)) continue;
    if (step.do === "if") executable ||= yes || no;
    else if (step.do === "repeat" || step.do === "while") executable ||= children;
    else executable = true;
  }
  return executable;
}

export function inspectScript(raw: any, knownScripts?: string[]) {
  const key = scriptKey(raw?.name);
  const name = knownScripts?.includes(key) ? key : key.trim();
  if (!name || name.length > 80) throw new AiError("脚本名称不能为空、超过 80 字符或使用非法键名");
  checkStructure(raw);
  const executable = inspectSteps(raw.steps, { left: 2000 });
  const script: BotScript = { ...raw, name };
  const check = validateBotScript(script, { knownScripts });
  return { script, check, executable };
}

export function requireRunnable(result: ReturnType<typeof inspectScript>): BotScript {
  const { script, check, executable } = result;
  const issue = check.issues.find((item) => item.severity === "error");
  if (issue) throw new AiError(`[${issue.path}] ${safeText(issue.message, 180)}`);
  if (!executable) throw new AiError("脚本至少需要 1 个已启用的有效步骤");
  return script;
}

export function saveLibraryScript(raw: unknown, run: boolean) {
  const lib = botManager.loadScripts();
  const result = inspectScript(raw, Object.keys(lib));
  const { script, check, executable } = result;
  if (run) requireRunnable(result);
  if (script.loop === true && !executable) throw new AiError("无限循环脚本至少需要 1 个已启用的有效步骤");
  const warnings = check.issues.filter((issue) => issue.severity !== "info");
  if (!run && (!check.ok || !executable) && script.enabled !== false && script.trigger && script.trigger.type !== "manual") {
    script.enabled = false;
    warnings.push({ severity: "warning", code: "disabled_draft", path: "enabled", message: "草稿未通过运行校验，已关闭自动触发" });
  }
  lib[script.name] = script;
  botManager.saveScripts(lib);
  botManager.eachInstance((inst) => inst.preloadScripts?.(lib));
  return { name: script.name, warnings };
}

export function startCheckedScript(inst: BotInstance | undefined, name: string, temporary = false) {
  if (!inst?.tryStartScript || !inst.bot?.entity || inst.destroyed || inst.isExplicitlyQuitting) {
    return { success: false, error: "机器人未在线或脚本引擎未就绪" };
  }
  try {
    const result = temporary ? inst.tryStartScript(name, { temporary: true }) : inst.tryStartScript(name);
    if (result?.success === true) return { success: true };
    return { success: false, error: safeText(result?.error || "脚本启动失败", 180, [inst.config?.password || ""]) };
  } catch {
    return { success: false, error: "脚本启动失败" };
  }
}
