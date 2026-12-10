import type { Socket } from "socket.io";
import { ClientCommands, validateBotScript } from "@mcbot/protocol";
import { botManager } from "../botManager";
import { type Ack, ok, fail } from "./ack";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasExecutableSteps(steps: unknown): boolean {
  if (!Array.isArray(steps)) return false;
  for (const s of steps) {
    if (!s || typeof s !== "object") continue;
    const step = s as Record<string, unknown>;
    if (step.disabled || typeof step.do !== "string" || step.do === "note") continue;
    if (step.do === "if") {
      if (hasExecutableSteps(step.then) || hasExecutableSteps(step.else)) return true;
      continue;
    }
    if (step.do === "repeat" || step.do === "while") {
      if (hasExecutableSteps(step.steps)) return true;
      continue;
    }
    return true;
  }
  return false;
}

/** 脚本库为全局（单主人）。运行/停止作用于指定机器人实例。 */
export function registerScriptHandlers(socket: Socket): void {
  socket.on(ClientCommands.SCRIPT_LIST, (payload: { id?: string } = {}, ack?: Ack) => {
    const lib = botManager.loadScripts();
    const inst = payload?.id ? botManager.getInstance(payload.id) : undefined;
    const running: string | null = inst?._runningScript?.name || null;
    const list = Object.entries(lib).map(([name, s]: [string, any]) => ({
      name,
      enabled: s.enabled !== false,
      description: s.description,
      trigger: s.trigger || { type: "manual" },
      loop: !!s.loop,
      loopDelay: s.loopDelay,
      server: s.server,
      category: s.category,
      stepCount: Array.isArray(s.steps) ? s.steps.length : 0,
      running: running === name,
    }));
    ack?.(ok(list));
  });

  socket.on(ClientCommands.SCRIPT_DETAIL, ({ name }: { name: string }, ack?: Ack) => {
    const lib = botManager.loadScripts();
    const key = typeof name === "string" ? name : "";
    ack?.(ok(key && !FORBIDDEN_KEYS.has(key) && Object.hasOwn(lib, key) ? lib[key] : null));
  });

  socket.on(ClientCommands.SCRIPT_SAVE, ({ script }: { script: any }, ack?: Ack) => {
    if (!script || typeof script.name !== "string" || !script.name.trim() || !Array.isArray(script.steps)) {
      return ack?.(fail("脚本格式不正确（需 name 与 steps 数组）"));
    }
    const name = script.name.trim();
    // API-9：基本形状/规模校验，挡畸形脚本入盘并广播到所有在线实例（之前只验 steps 是数组）
    if (name.length > 80) return ack?.(fail("脚本名过长(>80)"));
    if (FORBIDDEN_KEYS.has(name)) return ack?.(fail("脚本名非法"));
    if (script.steps.length > 2000) return ack?.(fail("脚本步数过多(>2000)"));
    // 步骤动作字段是 `do`（script_engine 用 step.do 派发），不是 type——
    // 之前 API-9 误校验 type 会让编辑器保存任何脚本都失败。
    if (!script.steps.every((s: any) => s && typeof s === "object" && typeof s.do === "string")) {
      return ack?.(fail("脚本步骤格式不正确（每步需含 do 字段）"));
    }
    if (script.loop === true && !hasExecutableSteps(script.steps)) {
      return ack?.(fail("无限循环脚本至少需要 1 个已启用的有效步骤"));
    }
    const normalized = { ...script, name };
    const lib = botManager.loadScripts();
    lib[name] = normalized;
    botManager.saveScripts(lib);
    botManager.eachInstance((inst) => inst.preloadScripts?.(lib));
    const check = validateBotScript(normalized, { knownScripts: Object.keys(lib) });
    const warnings = check.issues.filter((i) => i.severity !== "info");
    ack?.(ok({ warnings }));
  });

  socket.on(ClientCommands.SCRIPT_DELETE, ({ name }: { name: string }, ack?: Ack) => {
    const key = typeof name === "string" ? name : "";
    if (!key || FORBIDDEN_KEYS.has(key)) return ack?.(fail("脚本名非法"));
    const lib = botManager.loadScripts();
    if (Object.hasOwn(lib, key)) {
      delete lib[key];
      botManager.saveScripts(lib);
      botManager.eachInstance((inst) => {
        if (inst.deleteScript) inst.deleteScript(key);
        if (inst.preloadScripts) inst.preloadScripts(lib);
      });
    }
    ack?.(ok());
  });

  socket.on(ClientCommands.SCRIPT_START, ({ id, name }: { id: string; name: string }, ack?: Ack) => {
    const inst = botManager.getInstance(id);
    if (!inst?.startScript) return ack?.(fail("机器人需在线才能运行脚本"));
    const key = typeof name === "string" ? name : "";
    const lib = botManager.loadScripts();
    if (!key || FORBIDDEN_KEYS.has(key) || !Object.hasOwn(lib, key)) return ack?.(fail(`脚本不存在: ${name}`));
    try {
      if (inst.preloadScripts) inst.preloadScripts(lib);
      inst.startScript(key);
      ack?.(ok());
    } catch (e: any) {
      ack?.(fail(String(e?.message ?? e)));
    }
  });

  socket.on(ClientCommands.SCRIPT_STOP, ({ id }: { id: string }, ack?: Ack) => {
    const inst = botManager.getInstance(id);
    if (inst?.stopScript) inst.stopScript();
    ack?.(ok());
  });
}
