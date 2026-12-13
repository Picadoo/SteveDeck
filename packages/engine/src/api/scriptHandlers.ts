import type { Socket } from "socket.io";
import { ClientCommands } from "@mcbot/protocol";
import { inspectScript, requireRunnable, saveLibraryScript, scriptKey, startCheckedScript } from "../ai/scripts";
import { publicError } from "../ai/safety";
import { botManager } from "../botManager";
import { type Ack, ok, fail } from "./ack";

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
    const key = scriptKey(name);
    ack?.(ok(key && Object.hasOwn(lib, key) ? lib[key] : null));
  });

  socket.on(ClientCommands.SCRIPT_SAVE, (payload: { script: unknown }, ack?: Ack) => {
    try {
      const { warnings } = saveLibraryScript(payload?.script, false);
      ack?.(ok({ warnings }));
    } catch (error) {
      ack?.(fail(publicError(error, "保存脚本失败")));
    }
  });

  socket.on(ClientCommands.SCRIPT_DELETE, ({ name }: { name: string }, ack?: Ack) => {
    const key = scriptKey(name);
    if (!key) return ack?.(fail("脚本名非法"));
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

  socket.on(ClientCommands.SCRIPT_START, (payload: { id: string; name: string }, ack?: Ack) => {
    const inst = botManager.getInstance(payload?.id);
    if (!inst?.tryStartScript) return ack?.(fail("机器人未在线或脚本引擎未就绪"));
    const key = scriptKey(payload?.name);
    try {
      const lib = botManager.loadScripts();
      if (!key || !Object.hasOwn(lib, key)) return ack?.(fail("脚本不存在"));
      requireRunnable(inspectScript({ ...lib[key], name: key }));
      inst.preloadScripts?.(lib);
      const result = startCheckedScript(inst, key);
      ack?.(result.success ? ok() : fail(result.error || "脚本启动失败"));
    } catch (error) {
      ack?.(fail(publicError(error, "脚本启动失败")));
    }
  });

  socket.on(ClientCommands.SCRIPT_STOP, ({ id }: { id: string }, ack?: Ack) => {
    const inst = botManager.getInstance(id);
    if (inst?.stopScript) inst.stopScript();
    ack?.(ok());
  });
}
