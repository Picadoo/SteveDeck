import type { Server as IOServer, Socket } from "socket.io";
import { ClientCommands, type CommandAck, type BotSettings, validateBotScript } from "@mcbot/protocol";
import { botManager } from "../botManager";
import { type Ack, ok, fail } from "./ack";
import type { BotInstance } from "../types/botInstance";
import { manualKeyHeld } from "../utils/taskRun";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { isChatBlocked } = require("../utils/chatSafety"); // 命令安全过滤(API-1)：存储前即时拦截
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  listRulePacks,
  getRulePack,
  saveRulePack,
  deleteRulePack,
  resolveRulePacksForBot,
} = require("../rulePacks/store");

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const registryNames = new WeakMap<object, { items: readonly string[]; blocks: readonly string[] }>();
const controlKeys = ["forward", "back", "left", "right", "jump", "sprint", "sneak"];

function persistSettings(id: string, mutate: (s: BotSettings) => void): void {
  const cfg = botManager.getConfig(id);
  if (cfg) {
    cfg.settings = cfg.settings || {};
    mutate(cfg.settings);
    const live = botManager.getInstance(id);
    if (live?.config) live.config.settings = cfg.settings;
    botManager.save();
  }
}

// 战斗配置：把客户端传来的 config 按「已知键白名单 + 类型校验」逐字段拷进引擎状态(API-7)。
// 之前用 { ...inst.combatConfig, ...config } 直接 spread 原始客户端对象，会让任意键混入引擎运行态
// （污染/覆盖内部字段、塞进巨型对象等）。这里只接受 combat.js / BotInstance.js 定义的合法字段，
// 类型不符的键静默忽略；range 额外做范围夹取，避免 0/负数/超大值算出异常的攻击半径。
function sanitizeCombatConfig(prev: any, config: any): any {
  const out = { ...(prev || {}) };
  if (!config || typeof config !== "object") return out;
  if (typeof config.enabled === "boolean") out.enabled = config.enabled;
  if (typeof config.antiKb === "boolean") out.antiKb = config.antiKb;
  if (typeof config.attackPlayers === "boolean") out.attackPlayers = config.attackPlayers;
  if (typeof config.attackMobs === "boolean") out.attackMobs = config.attackMobs;
  if (typeof config.range === "number" && Number.isFinite(config.range)) {
    out.range = Math.max(1, Math.min(6, config.range)); // 攻击半径夹到合理区间(原版手够≈3-6)
  }
  if (typeof config.maxTargets === "number" && Number.isFinite(config.maxTargets)) {
    out.maxTargets = Math.max(1, Math.min(10, Math.floor(config.maxTargets)));
  }
  return out;
}

/** 注册全部功能模块的命令（开关 / 配置 / 动作）。 */
export function registerModuleHandlers(_io: IOServer, socket: Socket): void {
  const socketControlBots = new Set<string>();
  const socketId = socket.id || "default";

  socket.on("disconnect", () => {
    // P1-17：控制端断开后释放其持有的手动移动键，避免机器人持续按原方向移动
    for (const botId of socketControlBots) {
      const inst = botManager.getInstance(botId);
      if (!inst) continue;
      const statesMap = inst._manualControlStates;
      const ownedKeys = statesMap?.get(socketId);
      statesMap?.delete(socketId);
      const stillHeld = new Set<string>();
      if (statesMap) {
        for (const keys of statesMap.values()) {
          for (const k of keys) stillHeld.add(k);
        }
      }
      inst._manualControlActive = stillHeld.size > 0;
      if (ownedKeys && ownedKeys.size > 0) {
        for (const k of ownedKeys) {
          if (stillHeld.has(k)) continue;
          try {
            if (inst.rawMoveEnabled) {
              inst.setRawControl?.({ [k]: false });
            } else {
              inst.bot?.setControlState?.(k, false);
            }
          } catch {
            /* ignore */
          }
        }
      }
      if (!inst._manualControlActive && inst.rawMoveEnabled) {
        try {
          inst.stopRawMove?.();
        } catch {
          /* ignore */
        }
      }
    }
    socketControlBots.clear();
  });

  socket.on(
    ClientCommands.MODULE_TOGGLE,
    (
      { id, module, active, config }: { id: string; module: string; active: boolean; config?: any },
      ack?: Ack,
    ) => {
      const inst = botManager.getInstance(id);
      if (!inst) return ack?.(fail("机器人不存在"));
      try {
        switch (module) {
          case "combat":
            inst.combatConfig.enabled = active;
            persistSettings(id, (s) => (s.combat = active));
            break;
          case "fishing":
            if (typeof inst.setFishing === "function") inst.setFishing(active, config || {});
            else inst.fishingActive = active;
            persistSettings(id, (s) => {
              s.fishing = inst.fishingActive;
              s.fishingMode = inst.config.settings?.fishingMode || "vanilla";
            });
            break;
          case "automine":
            botManager.updateModuleSettings(() => {
              inst.toggleAutoMine?.(active, config || {});
              persistSettings(id, (s) => {
                const prevArea = (s.autoMine as any)?.area;
                const area = inst.autoMineTask?.area ?? prevArea;
                s.autoMine = {
                  active,
                  config: inst.autoMineTask?.config || config || {},
                  ...(area ? { area } : {}),
                } as any;
              });
            });
            break;
          case "auto_farm":
            inst.toggleAutoFarm?.(active, config || {});
            persistSettings(id, (s) => (s.autoFarm = active ? config || inst.farmTask?.config || {} : undefined));
            break;
          case "mob_hunter": {
            // 启动校验（如关键词模式空关键词）失败要回给 UI，否则开关假装开了但引擎根本没动
            const res = inst.toggleMobHunter?.(active, config || {});
            if (res && res.success === false) return ack?.(fail(res.error || "启动失败"));
            persistSettings(id, (s) => (s.mobHunter = { active, config: config || {} }));
            break;
          }
          case "follow":
            inst.toggleFollow?.(active, config || {});
            persistSettings(id, (s) => ((s as any).follow = { active, config: config || {} }));
            break;
          case "trash_cleaner": {
            const items = (config?.items) || config || [];
            inst.toggleTrashCleaner?.(active, items);
            // 存 {active, items}：之前只存了布尔值，重连后丢失黑名单
            persistSettings(id, (s) => ((s as any).trash_cleaner = { active, items }));
            break;
          }
          case "auto_use":
            inst.toggleAutoUse?.(active, config || {});
            persistSettings(
              id,
              (s) => ((s as any).autoUse = { active, rules: inst.autoUseTask?.rules || (config?.rules) || [] }),
            );
            break;
          case "auto_chat":
            inst.toggleAutoChat?.(active, config || {});
            // 存引擎收敛后的任务态（间隔下限夹取后的值），重连恢复用同一份
            persistSettings(id, (s) => ((s as any).autoChat = {
              active,
              config: {
                messages: inst.autoChatTask?.messages || [],
                intervalSec: inst.autoChatTask?.intervalSec || 60,
                random: !!inst.autoChatTask?.random,
              },
            }));
            break;
          case "player_watch":
            inst.togglePlayerWatch?.(active, config || {});
            persistSettings(id, (s) => ((s as any).playerWatch = {
              active,
              config: { names: inst.playerWatchTask?.names || [], notify: !!inst.playerWatchTask?.notify },
            }));
            break;
          default:
            return ack?.(fail(`未知模块 ${module}`));
        }
        // 开关状态经 BOT_STATUS(≤2s) 到 UI，不再单发死事件（UI 从未监听 module:state）
        ack?.(ok());
      } catch (e: any) {
        ack?.(fail(String(e?.message ?? e)));
      }
    },
  );

  socket.on(
    ClientCommands.MODULE_CONFIG,
    ({ id, module, config }: { id: string; module: string; config: any }, ack?: Ack) => {
      const inst = botManager.getInstance(id);
      if (!inst) return ack?.(fail("机器人不存在"));
      try {
        if (module === "combat") {
          // 白名单逐字段拷贝 + 类型校验，不把原始客户端对象 spread 进引擎状态(API-7)
          inst.combatConfig = sanitizeCombatConfig(inst.combatConfig, config);
          persistSettings(id, (s) => (s.combatConfig = inst.combatConfig));
        } else if (module === "auto_farm") {
          if (!config || typeof config !== "object" || Array.isArray(config)) return ack?.(fail("配置格式无效"));
          persistSettings(id, (s) => (s.autoFarm = { ...(s.autoFarm as object), ...config }));
        } else if (module === "mob_hunter") {
          if (!config || typeof config !== "object" || Array.isArray(config)) return ack?.(fail("配置格式无效"));
          persistSettings(id, (s) => (s.mobHunter = { active: !!inst.mobHunterTask?.active, config }));
        } else if (module === "automine") {
          if (!config || typeof config !== "object" || Array.isArray(config)) return ack?.(fail("配置格式无效"));
          persistSettings(id, (s) => (s.autoMine = { active: !!inst.autoMineTask?.active, config }));
        } else if (module === "auto_use") {
          if (!config || typeof config !== "object" || Array.isArray(config)) return ack?.(fail("配置格式无效"));
          if (Array.isArray(config.rules) && inst.autoUseTask) inst.autoUseTask.rules = config.rules;
          persistSettings(
            id,
            (s) => ((s as any).autoUse = { active: !!inst.autoUseTask?.active, rules: inst.autoUseTask?.rules || [] }),
          );
        }
        ack?.(ok());
      } catch (e: any) {
        ack?.(fail(String(e?.message ?? e)));
      }
    },
  );

  socket.on(
    ClientCommands.MODULE_ACTION,
    async (
      { id, module, action, args = {} }: { id: string; module: string; action: string; args?: any },
      ack?: Ack,
    ) => {
      if (module === "rulepack") {
        try {
          ack?.(await handleRulePackAction(id, action, args));
        } catch (e: any) {
          ack?.(fail(String(e?.message ?? e)));
        }
        return;
      }
      if (module === "script") {
        try {
          ack?.(handleScriptAction(id, action, args));
        } catch (e: any) {
          ack?.(fail(String(e?.message ?? e)));
        }
        return;
      }
      const inst = botManager.getInstance(id);
      if (!inst) return ack?.(fail("机器人不存在"));
      try {
        ack?.(await dispatchAction(inst, id, module, action, args, socketId, socketControlBots));
      } catch (e: any) {
        ack?.(fail(String(e?.message ?? e)));
      }
    },
  );
}

function dispatchAction(
  inst: BotInstance,
  id: string,
  module: string,
  action: string,
  args: any,
  socketId = "default",
  socketControlBots?: Set<string>,
): CommandAck | Promise<CommandAck> {
  switch (`${module}:${action}`) {
    // ===== 一键停止所有主动行为（脚本 + 模块 + 移动），保留定时脚本 =====
    case "bot:stopAll":
      return ok(inst.stopAllActions?.() ?? { success: false });

    // ===== 注册表查询：当前 bot 版本的物品/方块名列表（UI 配置输入拼写校验用） =====
    case "registry:names": {
      if (!inst.bot?.version) return fail("机器人未连接");
      const mc = inst.getMcData?.();
      if (!Array.isArray(mc?.itemsArray) || !Array.isArray(mc.blocksArray)) return fail("注册表不可用");
      let names = registryNames.get(mc);
      if (!names) {
        names = {
          items: Object.freeze(mc.itemsArray.map((item: { name: string }) => item.name)),
          blocks: Object.freeze(mc.blocksArray.map((block: { name: string }) => block.name)),
        };
        registryNames.set(mc, names);
      }
      return ok({ version: inst.bot.version, ...names });
    }

    case "window:get":
      return ok(inst.getWindow?.() ?? null);
    case "window:click":
      if (typeof inst.clickWindowSlot !== "function") return fail("机器人离线或当前模式不支持容器操作");
      inst.markManualGuiIntent?.();
      // 录制：按点中槽位的物品名录成 find_and_click_slot（趁界面还开着、槽位有物品）
      inst.recorder?.note?.("window_click", { slot: Number(args.slot), button: Number(args.button ?? 0) });
      return inst
        .clickWindowSlot(Number(args.slot), Number(args.button ?? 0), Number(args.mode ?? 0),
          args.windowId === undefined ? undefined : Number(args.windowId))
        .then((w: any) => ok(w))
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "window:close":
      if (inst.bot?.currentWindow && (args.windowId === undefined || Number(args.windowId) === inst.bot.currentWindow.id)) {
        inst.markManualGuiIntent?.();
      }
      inst.recorder?.note?.("window_close", {});
      return ok({
        closed: inst.closeGui?.(args.windowId === undefined ? undefined : Number(args.windowId)) ?? false,
      });
    case "window:openAt":
      if (typeof inst.openContainerAt !== "function") return fail("机器人离线或当前模式不支持容器操作");
      return inst
        .openContainerAt(Number(args.x), Number(args.y), Number(args.z), { manual: true })
        .then((w: any) => ok(w))
        .catch((e: any) => fail(String(e?.message ?? e)));
    // 主动探查：用背包物品开菜单→抓内容→关闭（玩家一键看清菜单里有什么）
    case "window:explore":
      if (typeof inst.exploreMenuItem !== "function") return fail("机器人离线或当前模式不支持菜单探查");
      return inst
        .exploreMenuItem(String(args.item || ""), {
          clickPath: Array.isArray(args.clickPath) ? args.clickPath : undefined,
          keep: !!args.keep,
        })
        .then((r: any) => ok(r))
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "window:menuCandidates":
      return ok(inst.listMenuCandidates?.() ?? []);

    // ===== 原生 JS 自定义脚本 =====
    case "js:list":
      return ok(
        Object.values(botManager.loadCustomScripts()).map((s: any) => ({
          name: s.name,
          pinned: !!s.pinned,
          updatedAt: s.updatedAt || s.createdAt || null,
        })),
      );
    case "js:get": {
      const name = String(args.name || "");
      const lib = botManager.loadCustomScripts();
      return ok(name && !FORBIDDEN_KEYS.has(name) && Object.hasOwn(lib, name) ? lib[name] : null);
    }
    case "js:save": {
      const name = String(args.name || "").trim();
      if (!name || name.length > 80 || FORBIDDEN_KEYS.has(name)) return fail("脚本名无效或过长");
      const lib = botManager.loadCustomScripts();
      const now = Date.now();
      const prev = Object.hasOwn(lib, name) ? lib[name] : undefined;
      lib[name] = {
        name,
        code: String(args.code || ""),
        pinned: !!prev?.pinned,
        createdAt: prev?.createdAt || now,
        updatedAt: now,
      };
      botManager.saveCustomScripts(lib);
      return ok();
    }
    case "js:pin": {
      const name = String(args.name || "");
      const lib = botManager.loadCustomScripts();
      const s = name && !FORBIDDEN_KEYS.has(name) && Object.hasOwn(lib, name) ? lib[name] : null;
      if (!s) return fail("脚本不存在");
      s.pinned = !!args.pinned;
      botManager.saveCustomScripts(lib);
      return ok();
    }
    case "js:delete": {
      const name = String(args.name || "");
      if (!name || FORBIDDEN_KEYS.has(name)) return fail("脚本名非法");
      const lib = botManager.loadCustomScripts();
      if (Object.hasOwn(lib, name)) {
        delete lib[name];
        botManager.saveCustomScripts(lib);
      }
      return ok();
    }
    case "js:run": {
      // 默认关闭：自定义 JS 等于在引擎主机上执行任意代码（可读 bots.json 明文密码、跑系统命令），
      // 而移动端是带令牌的局域网配对——默认开放≈持令牌即可 RCE。需显式 ENGINE_ALLOW_JS=1 开启。
      if (process.env.ENGINE_ALLOW_JS !== "1")
        return fail("引擎已禁用自定义 JS（有主机代码执行风险）。需在引擎 .env 设 ENGINE_ALLOW_JS=1 开启");
      const runName = String(args.name || "");
      const lib = botManager.loadCustomScripts();
      const saved = runName && !FORBIDDEN_KEYS.has(runName) && Object.hasOwn(lib, runName) ? lib[runName] : null;
      const code = args.code != null ? String(args.code) : String(saved?.code || "");
      if (!code.trim()) return fail("脚本为空");
      if (!inst.runCustomJs) return fail("机器人需在线才能运行");
      const r = inst.runCustomJs(String(args.name || "临时脚本"), code);
      return r?.ok ? ok() : fail(r?.error || "运行失败");
    }
    case "js:stop":
      return ok({ stopped: inst.stopCustomJs?.() ?? false });

    // ===== 机器人视角（自研轻量 3D 视角） =====
    case "viewer:start":
      // 模块未挂载（旧版 lite 假人/模块挂载失败）时给友好提示，而不是 TypeError 炸 handler
      if (typeof inst.startViewer !== "function")
        return fail("该机器人未加载视角模块（重启机器人后重试）");
      return ok(inst.startViewer(!!args.firstPerson, args.viewDistance));
    case "viewer:stop":
      return ok({ stopped: inst.stopViewer?.() ?? false });
    case "auto_farm:scan":
      inst.scanFarmland?.();
      return ok();
    case "auto_farm:stats":
      return ok(inst.getFarmStats?.() ?? null);
    case "automine:stats":
      return ok(inst.getMineStats?.() ?? null);
    // 轻量模块的运行统计（模块页 3.5s 轮询展示「在干什么」）
    case "combat:stats":
      return ok(inst.getCombatStats?.() ?? null);
    case "fishing:pondScan":
      return ok(inst.scanFishingPond?.());
    case "fishing:pondLock":
      return typeof inst.lockFishingPond === 'function' ? ok(inst.lockFishingPond()) : fail('当前适配未提供鱼池活动区锁定');
    case "connection:route":
      return ok((inst as any)._connectionProxy ? ((inst as any)._proxyStatus || { type: 'socks5', connected: false }) : { type: 'direct' });
    // 龙核心底层接口：配置是静态数据，服务器业务映射在 profile 中隔离。
    case "dragoncore:inspect":
      return ok(require('../modules/dragoncore/runtime').getDragonCore(inst).inspect());
    case "dragoncore:config":
      return ok(require('../modules/dragoncore/runtime').getDragonCore(inst).config(args.name));
    case "dragoncore:configure": {
      const profile = require('../modules/dragoncore/profiles').configureProfile(inst.config, args);
      persistSettings(id, s => { (s as any).dragonCore = profile; });
      return ok(require('../modules/dragoncore/runtime').getDragonCore(inst).inspect());
    }
    case "dragoncore:key": {
      inst.markManualGuiIntent?.();
      const res = require('../modules/mod_menu_key').pressDragonKey(inst, args.key);
      inst.recorder?.note?.("dragoncore_key", { key: String(args.key || "") });
      return ok(res);
    }
    case "dragoncore:waitGui":
      return require('../modules/dragoncore/runtime').getDragonCore(inst).waitForGui({
        name: args.name, afterRevision: args.afterRevision, timeoutMs: args.timeoutMs,
      }).then(ok);
    case "dragoncore:open":
      inst.markManualGuiIntent?.();
      return require('../modules/mod_menu_key').pressMenuKey(inst, 'dragoncore', args.key).then((r: any) => {
        inst.recorder?.note?.("mod_key", { provider: "dragoncore", key: String(args.key || "T") });
        return ok(r);
      });
    case "dragoncore:click":
      inst.markManualGuiIntent?.();
      return require('../modules/mod_menu_key').pressMenuKey(inst, 'dragoncore', 'T', {
        token: args.token, buttonId: args.buttonId, slotKey: args.slotKey, mouse: args.mouse,
      }).then((r: any) => {
        inst.recorder?.note?.("mod_click", { label: r?.clicked || "", slotKey: args.slotKey, mouse: args.mouse });
        return ok(r);
      });
    case "dragoncore:refresh":
      inst.markManualGuiIntent?.();
      return require('../modules/mod_menu_key').pressMenuKey(inst, 'dragoncore', 'T', { token: args.token, refresh: true }).then(ok);
    case "modkey:press":
      inst.markManualGuiIntent?.();
      return require('../modules/mod_menu_key').pressMenuKey(inst, args.provider || 'vexview', args.key || 'G').then((r: any) => {
        inst.recorder?.note?.("mod_key", {
          provider: String(r?.provider || args.provider || "vexview"),
          key: String(r?.key || args.key || "G"),
        });
        return ok(r);
      });
    case "modkey:click":
      inst.markManualGuiIntent?.();
      return require('../modules/mod_menu_key').pressMenuKey(inst, 'dragoncore', 'T', { token: args.token, buttonId: args.buttonId, slotKey: args.slotKey, mouse: args.mouse }).then((r: any) => {
        inst.recorder?.note?.("mod_click", { label: r?.clicked || "", slotKey: args.slotKey, mouse: args.mouse });
        return ok(r);
      });
    case "modkey:refresh":
      inst.markManualGuiIntent?.();
      return require('../modules/mod_menu_key').pressMenuKey(inst, 'dragoncore', 'T', { token: args.token, refresh: true }).then(ok);
    case "fishing:stats":
      return ok(inst.getFishingStats?.() ?? null);
    case "particle:stats":
      return ok(inst.getParticleObservation?.() ?? null);
    case "follow:stats":
      return ok(inst.getFollowStats?.() ?? null);
    case "trash_cleaner:stats":
      return ok(inst.getTrashStats?.() ?? null);
    case "auto_use:stats":
      return ok(inst.getAutoUseStats?.() ?? null);
    case "auto_chat:stats":
      return ok(inst.getAutoChatStats?.() ?? null);
    case "player_watch:stats":
      return ok(inst.getPlayerWatchStats?.() ?? null);
    // 盯人命中记录（模块页「查看记录」按需拉取，不进状态推送）
    case "player_watch:log":
      return ok(inst.getPlayerWatchLog?.() ?? { names: [], total: 0, hits: [] });
    case "automine:sel1": {
      const res = inst.setMineAreaSel1?.();
      return res?.success ? ok(res) : fail(res?.error || "设置失败");
    }
    case "automine:sel2": {
      const res = inst.setMineAreaSel2?.();
      return res?.success ? ok(res) : fail(res?.error || "设置失败");
    }
    case "automine:clearArea":
      return ok(inst.clearMineArea?.() ?? { success: true });
    case "mob_hunter:stats":
      return ok(inst.getMobHunterStats?.() ?? null);
    case "mob_hunter:sel1": {
      const res = inst.setHuntSel1?.();
      if (res?.success) persistHunterArea(id, inst);
      return res?.success ? ok(res) : fail(res?.error || "设置失败");
    }
    case "mob_hunter:sel2": {
      const res = inst.setHuntSel2?.();
      if (res?.success) persistHunterArea(id, inst);
      return res?.success ? ok(res) : fail(res?.error || "设置失败");
    }
    case "mob_hunter:clearArea": {
      const res = inst.clearHuntArea?.();
      if (res?.success) persistHunterArea(id, inst);
      return res?.success ? ok(res) : fail(res?.error || "设置失败");
    }
    case "mob_hunter:areaCircle": {
      const res = inst.setHuntAreaCircle?.(Number(args.radius) || 50);
      if (res?.success) persistHunterArea(id, inst);
      return res?.success ? ok(res) : fail(res?.error || "设置失败");
    }
    case "mob_hunter:areaBox": {
      const c = ["x1", "y1", "z1", "x2", "y2", "z2"].map((k) => Number(args[k]) || 0);
      const res = inst.setHuntAreaBox?.(...c);
      if (res?.success) persistHunterArea(id, inst);
      return res?.success ? ok(res) : fail(res?.error || "设置失败");
    }
    case "mob_hunter:return":
      inst.returnToHuntArea?.();
      return ok();
    case "location:save": {
      if (args.command && isChatBlocked(String(args.command))) return fail("到达指令被安全过滤拦截"); // API-1
      const res = inst.saveLocation?.(
        String(args.name || ""),
        args.command ? String(args.command) : undefined,
        Array.isArray(args.steps) ? args.steps : undefined,
      );
      if (res?.success) {
        persistLocations(id, inst);
        return ok(res.location);
      }
      return fail(res?.error || "保存失败");
    }
    case "location:delete": {
      const res = inst.deleteLocation?.(String(args.locationId));
      if (res?.success) {
        persistLocations(id, inst);
        return ok();
      }
      return fail(res?.error || "删除失败");
    }
    case "location:goto": {
      const loc = (inst.savedLocations || []).find(
        (l: any) => l.id === args.locationId || l.name === args.locationId,
      );
      inst.recorder?.note?.("goto_location", { name: loc?.name || String(args.locationId) });
      const res = inst.goToLocation?.(String(args.locationId));
      return res?.success ? ok() : fail(res?.error || "前往失败");
    }
    case "location:set-reach": {
      if (args.command && isChatBlocked(String(args.command))) return fail("到达指令被安全过滤拦截"); // API-1
      const res = inst.setLocationReach?.(String(args.locationId), {
        command: args.command !== undefined ? String(args.command || "") : undefined,
        steps: Array.isArray(args.steps) ? args.steps : undefined,
      });
      if (res?.success) {
        persistLocations(id, inst);
        return ok(res.location);
      }
      return fail(res?.error || "更新失败");
    }
    case "npc:scan":
      return ok(inst.scanNearbyNPCs?.() ?? []);
    case "npc:interact":
      if (typeof inst.interactWithNPC !== "function") return fail("机器人离线或交互模块未就绪");
      inst.markManualGuiIntent?.();
      return Promise.resolve(inst.interactWithNPC(String(args.id ?? args.name ?? "")))
        .then((res: any) => {
          inst.recorder?.note?.("interact", { target: res?.label || String(args.name ?? args.id ?? "") });
          return ok(res);
        })
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "entity:attack":
      if (typeof inst.attackEntityById !== "function") return fail("机器人离线或攻击模块未就绪");
      return Promise.resolve(inst.attackEntityById(Number(args.id)))
        .then((res: any) => ok(res))
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "block:interact": {
      const bx = Number(args.x), by = Number(args.y), bz = Number(args.z);
      if (![bx, by, bz].every(Number.isFinite)) return fail("方块坐标无效");
      if (typeof inst.interactWithBlock !== "function") return fail("机器人离线或交互模块未就绪");
      inst.markManualGuiIntent?.();
      return Promise.resolve(inst.interactWithBlock(Math.floor(bx), Math.floor(by), Math.floor(bz)))
        .then((res: any) => ok(res))
        .catch((e: any) => fail(String(e?.message ?? e)));
    }
    case "container:scan":
      return ok(inst.scanContainers?.() ?? []);
    case "move:goto": {
      const gx = Number(args.x), gy = Number(args.y), gz = Number(args.z);
      if (![gx, gy, gz].every(Number.isFinite)) return fail("坐标无效"); // API-11：挡 NaN 入寻路
      inst.recorder?.note?.("goto", { x: gx, y: gy, z: gz });
      inst.move?.(gx, gy, gz);
      return ok();
    }
    case "move:stop":
      try {
        inst._manualControlStates?.clear();
        inst._manualControlActive = false;
        inst.clearPathfinderGoal?.();
        inst.bot?.clearControlStates?.();
        inst.stopRawMove?.(); // 直接移动模式：停掉坐标包循环、恢复物理
      } catch {
        /* ignore */
      }
      return ok();

    // ===== 手动操控（虚拟摇杆 / 方向键）：setControlState 持续控制 =====
    case "move:control": {
      const b = inst.bot;
      if (!b?.entity) return fail("机器人离线");
      const held = inst._manualControlStates?.get(socketId) ?? new Set<string>();
      const changes: Record<string, boolean> = {};
      let pressed = false;
      for (const key of controlKeys) {
        if (!Object.hasOwn(args, key)) continue;
        if (args[key]) {
          held.add(key);
          changes[key] = true;
          pressed = true;
        } else if (held.delete(key) && !manualKeyHeld(inst, key)) {
          changes[key] = false;
        }
      }
      if (held.size) {
        inst._manualControlStates ??= new Map();
        inst._manualControlStates.set(socketId, held);
        socketControlBots?.add(id);
      } else {
        inst._manualControlStates?.delete(socketId);
        socketControlBots?.delete(id);
      }
      inst._manualControlActive = !!inst._manualControlStates?.size;
      if (pressed) {
        try {
          inst.clearPathfinderGoal?.();
        } catch {}
      } else if (!Object.keys(changes).length) return ok();

      // 模组服：物理算不动 → 走「直接坐标包移动」（同一套 UI 控制，引擎侧透明切换）
      if (inst.rawMoveEnabled) {
        try {
          inst.setRawControl(changes);
        } catch {
          /* ignore */
        }
        return ok();
      }
      for (const key of controlKeys) {
        if (key in changes) {
          try {
            b.setControlState(key, changes[key]);
          } catch {
            /* ignore */
          }
        }
      }
      return ok();
    }
    case "move:turn": {
      const b = inst.bot;
      if (!b?.entity) return fail("机器人离线");
      const baseYaw = Number.isFinite(b.entity.yaw) ? Number(b.entity.yaw) : 0;
      const basePitch = Number.isFinite(b.entity.pitch) ? Number(b.entity.pitch) : 0;
      let rawYaw: number;
      let rawPitch: number;
      if (args.yaw !== undefined) {
        const absYaw = Number(args.yaw);
        if (!Number.isFinite(absYaw)) return fail("转向角度无效");
        rawYaw = absYaw;
        rawPitch = basePitch;
      } else {
        const dyaw = args.dyaw === undefined ? 0 : Number(args.dyaw);
        const dpitch = args.dpitch === undefined ? 0 : Number(args.dpitch);
        if (!Number.isFinite(dyaw) || !Number.isFinite(dpitch)) return fail("转向增量无效");
        const clampedDyaw = Math.max(-Math.PI * 2, Math.min(Math.PI * 2, dyaw));
        const clampedDpitch = Math.max(-Math.PI, Math.min(Math.PI, dpitch));
        rawYaw = baseYaw + clampedDyaw;
        rawPitch = basePitch + clampedDpitch;
      }
      const yaw = Math.atan2(Math.sin(rawYaw), Math.cos(rawYaw));
      const pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, rawPitch));
      try {
        b.look(yaw, pitch, false);
      } catch {
        /* ignore */
      }
      return ok();
    }

    // ===== 模拟按键：一次性动作（攻击/使用/换手/丢弃/选快捷栏）。无头 bot 发对应封包，服务器可感知。 =====
    case "move:tap": {
      const b = inst.bot;
      if (!b?.entity) return fail("机器人离线");
      const act = String(args.action || "");
      try {
        if (act === "attack") {
          const target = b.entityAtCursor?.(3);
          if (target) b.attack(target); // swingArm 只有动画，攻击还需要 use_entity 包
          else b.swingArm?.("right");
        } else if (act === "use") {
          inst.markManualGuiIntent?.();
          const target = b.entityAtCursor?.(3);
          if (target) {
            return Promise.resolve(b.activateEntity(target))
              .then(() => ok()).catch((e: any) => fail(String(e?.message ?? e)));
          }
          const block = b.blockAtCursor?.(4.5);
          if (block) {
            return Promise.resolve(b.activateBlock(block))
              .then(() => ok()).catch((e: any) => fail(String(e?.message ?? e)));
          }
          b.activateItem?.(); // 右键使用手持物
          if (typeof inst.pushOneShot === "function") {
            inst.pushOneShot(() => { try { if (inst.bot === b) b.deactivateItem?.(); } catch { /* ignore */ } }, 120);
          } else {
            setTimeout(() => { try { if (inst.bot === b) b.deactivateItem?.(); } catch { /* ignore */ } }, 120);
          }
        } else if (act === "swap") {
          if (typeof b.swapHandItems === "function") b.swapHandItems().catch(() => {}); // F 换手
        } else if (act === "drop") {
          const it = b.heldItem;
          if (it) b.toss(it.type, it.metadata ?? null, 1).catch(() => {}); // Q 丢弃一个
        } else if (act === "slot") {
          const n = Math.max(0, Math.min(8, Math.floor(Number(args.slot) || 0)));
          b.setQuickBarSlot?.(n); // 选快捷栏 0-8
        } else {
          return fail("未知动作");
        }
      } catch (e: any) {
        return fail(String(e?.message ?? e));
      }
      return ok();
    }

    // ===== 行为设置：寻路破坏模式 / 复活后指令 / 防挂机踢 / 切服恢复 =====
    case "behavior:get":
      return ok({
        allowDig: !!inst.config?.settings?.allowDig,
        respawnCommand: inst.config?.settings?.respawnCommand || "",
        returnOnDeath: !!inst.config?.settings?.returnOnDeath,
        antiAfk: inst.config?.settings?.lite
          ? inst.config?.settings?.antiAfk !== false
          : !!inst.config?.settings?.antiAfk,
        rejoinCommand: inst.config?.settings?.rejoinCommand || "",
      });
    case "behavior:setDig": {
      const allow = !!args.allow;
      persistSettings(id, (s) => {
        (s as any).allowDig = allow;
      });
      inst.applyMovements?.(); // 立即生效，无需重连
      return ok({ allowDig: allow });
    }
    case "behavior:setRespawnCmd": {
      const c = String(args.command || "").trim();
      // API-1：存储前过安全过滤（即时反馈；执行时 BotInstance 也会再过一道）
      if (c && isChatBlocked(c)) return fail("该指令被安全过滤拦截，未保存");
      persistSettings(id, (s) => {
        (s as any).respawnCommand = c || undefined;
      });
      return ok({ respawnCommand: c });
    }
    case "behavior:setReturnOnDeath": {
      const on = !!args.on;
      persistSettings(id, (s) => {
        (s as any).returnOnDeath = on || undefined;
      });
      return ok({ returnOnDeath: on });
    }
    case "behavior:setAntiAfk": {
      const on = !!args.on;
      persistSettings(id, (s) => {
        (s as any).antiAfk = on;
      });
      inst.setAntiAfk?.(on);
      return ok({ antiAfk: on });
    }
    case "behavior:setRejoinCmd": {
      const c = String(args.command || "").trim();
      if (c && isChatBlocked(c)) return fail("该指令被安全过滤拦截，未保存");
      persistSettings(id, (s) => {
        (s as any).rejoinCommand = c || undefined;
      });
      return ok({ rejoinCommand: c });
    }
    // ===== 通用消息监听统计 =====
    case "monitor:get":
      return ok(inst.getMonitor?.() ?? { rules: [], stats: {} });
    case "monitor:refreshValuation":
      return typeof (inst as any).refreshFishValuation === "function" ? ok((inst as any).refreshFishValuation()) : fail("估值模块尚未就绪");
    case "monitor:setRules":
      return ok(inst.setMonitorRules?.(args.rules || []) ?? { rules: [], stats: {} });
    case "monitor:reset":
      return ok(inst.resetMonitorStats?.() ?? { rules: [], stats: {} });
    case "monitor:test":
      return ok(
        inst.testMonitorRule?.(args.pattern, args.valueGroup, !!args.numberMode, args.sample) ?? {
          ok: false,
        },
      );
    case "scoreboard:get":
      return ok(inst.getScoreboard?.() ?? null);
    case "inventory:sync":
      // 手动刷新 = 显式快照请求：force 绕过签名去重（否则内容没变时引擎不发包、UI 还报「已刷新」）
      inst.syncInventory?.(true);
      return ok();
    case "inventory:drop":
      if (typeof inst.dropSlot !== "function") return fail("机器人离线或背包模块未就绪");
      inst.recorder?.note?.("drop", { slot: Number(args.slot) });
      return inst
        .dropSlot(Number(args.slot))
        .then(() => ok())
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "inventory:equip":
      if (typeof inst.equipSlot !== "function") return fail("机器人离线或背包模块未就绪");
      inst.recorder?.note?.("equip", { slot: Number(args.slot) });
      return inst
        .equipSlot(Number(args.slot))
        .then(() => ok())
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "inventory:hold":
      if (typeof inst.holdSlot !== "function") return fail("机器人离线或背包模块未就绪");
      inst.recorder?.note?.("equip", { slot: Number(args.slot) });
      return inst
        .holdSlot(Number(args.slot))
        .then(() => ok())
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "inventory:use":
      if (typeof inst.useSlot !== "function") return fail("机器人离线或背包模块未就绪");
      inst.markManualGuiIntent?.();
      // 录制要趁物品还在原槽位：先记录再执行（useSlot 会把物品移到手上）
      inst.recorder?.note?.("use", { slot: Number(args.slot), sneak: !!args.sneak });
      return inst
        .useSlot(Number(args.slot), { sneak: !!args.sneak })
        .then(() => ok())
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "inventory:offhand":
      if (typeof inst.offhandSlot !== "function") return fail("机器人离线或背包模块未就绪");
      inst.recorder?.note?.("equip", { slot: Number(args.slot), dest: "off-hand" });
      return inst
        .offhandSlot(Number(args.slot))
        .then(() => ok())
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "inventory:move":
      if (typeof inst.moveSlot !== "function") return fail("机器人离线或背包模块未就绪");
      inst.recorder?.note?.("move", { from: Number(args.from), to: Number(args.to) });
      return inst
        .moveSlot(Number(args.from), Number(args.to))
        .then(() => ok())
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "inventory:readBook":
      if (typeof inst.readBookSlot !== "function") return fail("机器人离线或背包模块未就绪");
      try {
        return ok(inst.readBookSlot(Number(args.slot)));
      } catch (e: any) {
        return fail(String(e?.message ?? e));
      }
    case "inventory:writeBook":
      if (typeof inst.writeBookSlot !== "function") return fail("机器人离线或背包模块未就绪");
      return inst
        .writeBookSlot(Number(args.slot), Array.isArray(args.pages) ? args.pages : [])
        .then(() => ok())
        .catch((e: any) => fail(String(e?.message ?? e)));
    case "scheduler:add": {
      const sched = args.schedule;
      // API-9：形状与安全校验——验证时间/指令字段并过 chatSafety，避免垃圾或危险指令入盘
      if (!sched || typeof sched !== "object" || Array.isArray(sched)) return fail("定时任务格式无效");
      const time = typeof sched.time === "string" ? sched.time.trim() : "";
      const rawCmd = sched.command ?? sched.cmd;
      const command = typeof rawCmd === "string" ? rawCmd.trim() : "";
      const scriptName = typeof sched.script === "string" ? sched.script.trim() : "";
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return fail("定时时间格式无效（需 00:00-23:59）");
      if (!command && !scriptName) return fail("定时任务需指定指令或脚本");
      if (command && isChatBlocked(command)) return fail("定时指令被安全策略拦截，未保存");
      let nextList: any[] = [];
      let overflow = false;
      persistSettings(id, (s) => {
        if (!Array.isArray(s.schedules)) s.schedules = [];
        if (s.schedules.length >= 50) {
          overflow = true;
          return;
        }
        const entry: any = { time };
        if (command) entry.command = command;
        if (scriptName) entry.script = scriptName;
        s.schedules.push(entry);
        nextList = s.schedules;
      });
      if (overflow) return fail("定时任务数量已达上限(50)");
      inst.refreshScheduler?.();
      return ok(nextList);
    }
    case "scheduler:remove": {
      const idx = Number(args.index);
      let nextList: any[] = [];
      let invalid = false;
      persistSettings(id, (s) => {
        if (!Array.isArray(s.schedules)) s.schedules = [];
        if (!Number.isInteger(idx) || idx < 0 || idx >= s.schedules.length) {
          invalid = true;
          return;
        }
        s.schedules.splice(idx, 1);
        nextList = s.schedules;
      });
      if (invalid) return fail("定时任务索引无效");
      inst.refreshScheduler?.();
      return ok(nextList);
    }
    case "scheduler:list": {
      const cfg = botManager.getConfig(id);
      const list = Array.isArray(cfg?.settings?.schedules)
        ? cfg.settings.schedules
        : Array.isArray(inst.config?.settings?.schedules)
          ? inst.config.settings.schedules
          : [];
      return ok(list);
    }
    // ===== 录制：把玩家操作录成脚本步骤 =====
    case "recording:start":
      return ok(inst.recorder?.start?.() ?? { active: false, count: 0 });
    case "recording:stop":
      return ok(inst.recorder?.stop?.() ?? { steps: [], count: 0 });
    case "recording:status":
      return ok(inst.recorder?.status?.() ?? { active: false, count: 0, last: null });
    case "recording:mark": {
      // 踩点：取机器人当前精确坐标；录制中则插一条 goto，否则只回坐标供前端复制/存地点
      const p = inst.bot?.entity?.position;
      if (!p) return fail("机器人不在线");
      const coord = { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) };
      const rec = !!inst.recorder?.active;
      if (rec) inst.recorder.note("goto", coord);
      return ok({ ...coord, recorded: rec });
    }
    default:
      return fail(`未知操作 ${module}:${action}`);
  }
}

function persistLocations(id: string, inst: BotInstance): void {
  persistSettings(id, (s) => {
    s.savedLocations = inst.savedLocations;
  });
}

function persistHunterArea(id: string, inst: BotInstance): void {
  persistSettings(id, (s) => {
    const cur = (s.mobHunter && (s.mobHunter as any).config) || {};
    s.mobHunter = {
      active: !!inst.mobHunterTask?.active,
      config: { ...cur, huntArea: inst.mobHunterTask?.huntArea },
    };
  });
}

async function handleRulePackAction(id: string, action: string, args: any): Promise<CommandAck> {
  switch (action) {
    case "list": {
      const cfg = id ? botManager.getConfig(id) : undefined;
      const activeIds = cfg ? resolveRulePacksForBot(cfg).map((p: any) => p.id) : [];
      return ok({ packs: listRulePacks(), activeIds });
    }
    case "active": {
      const cfg = id ? botManager.getConfig(id) : undefined;
      return ok({ packs: cfg ? resolveRulePacksForBot(cfg) : [] });
    }
    case "get": {
      const pack = getRulePack(String(args.packId || ""));
      return pack ? ok(pack) : fail("规则包不存在");
    }
    case "save": {
      const summary = saveRulePack(args.pack);
      botManager.refreshRulePacks();
      return ok(summary);
    }
    case "delete": {
      const deleted = deleteRulePack(String(args.packId || ""));
      if (!deleted) return fail("规则包不存在");
      botManager.refreshRulePacks();
      return ok({ deleted: true });
    }
    case "reload": {
      const packs = botManager.refreshRulePacks();
      const cfg = id ? botManager.getConfig(id) : undefined;
      const activeIds = cfg ? resolveRulePacksForBot(cfg).map((p: any) => p.id) : [];
      return ok({ packs, activeIds });
    }
    case "bind": {
      const packId = String(args.packId || "").trim();
      const mode = String(args.mode || "enable");
      if (!getRulePack(packId)) return fail("规则包不存在");
      const cfg = botManager.getConfig(id);
      if (!cfg) return fail("机器人不存在");
      persistSettings(id, (s) => {
        const enabled = new Set(Array.isArray(s.rulePackIds) ? s.rulePackIds : []);
        const disabled = new Set(Array.isArray(s.disabledRulePackIds) ? s.disabledRulePackIds : []);
        if (mode === "enable") {
          enabled.add(packId);
          disabled.delete(packId);
        } else if (mode === "disable") {
          enabled.delete(packId);
          disabled.add(packId);
        } else {
          enabled.delete(packId);
          disabled.delete(packId);
        }
        s.rulePackIds = enabled.size ? [...enabled] : undefined;
        s.disabledRulePackIds = disabled.size ? [...disabled] : undefined;
      });
      botManager.refreshRulePacks();
      const updatedCfg = botManager.getConfig(id);
      return ok({ activeIds: updatedCfg ? resolveRulePacksForBot(updatedCfg).map((p: any) => p.id) : [] });
    }
    case "copyScripts": {
      const pack = getRulePack(String(args.packId || ""));
      if (!pack) return fail("规则包不存在");
      const list = Array.isArray(pack.scripts) ? pack.scripts : [];
      if (list.length === 0) return fail("该规则包没有附带脚本");
      const lib = botManager.loadScripts();
      const overwrite = !!args.overwrite;
      let copied = 0;
      for (const s of list) {
        if (!s?.name || FORBIDDEN_KEYS.has(s.name)) continue;
        if (!overwrite && Object.hasOwn(lib, s.name)) continue;
        lib[s.name] = s;
        copied++;
      }
      botManager.saveScripts(lib);
      botManager.eachInstance((inst) => inst.preloadScripts?.(lib));
      return ok({ copied, total: list.length });
    }
    case "runAction": {
      const inst = botManager.getInstance(id);
      if (!inst || typeof inst.runRulePackAction !== "function") {
        return fail("机器人离线或监听模块未就绪");
      }
      const res = await inst.runRulePackAction(String(args.packId || ""), String(args.actionId || ""));
      return ok(res);
    }
    default:
      return fail(`未知规则包操作: ${action}`);
  }
}

function handleScriptAction(id: string, action: string, args: any): CommandAck {
  switch (action) {
    case "toggle": {
      const name = typeof args?.name === "string" ? args.name.trim() : "";
      if (!name || FORBIDDEN_KEYS.has(name)) return fail("脚本名非法");
      const lib = botManager.loadScripts();
      if (!Object.hasOwn(lib, name)) return fail(`脚本不存在: ${name}`);
      const enabled = args?.enabled !== false;
      lib[name] = { ...lib[name], enabled };
      botManager.saveScripts(lib);
      botManager.eachInstance((inst) => inst.preloadScripts?.(lib));
      return ok({ name, enabled });
    }
    case "validate": {
      const lib = botManager.loadScripts();
      const knownScripts = Object.keys(lib);
      const inst = id ? botManager.getInstance(id) : undefined;
      const cfg = id ? botManager.getConfig(id) : undefined;
      const rawLocs = inst?.savedLocations || cfg?.settings?.savedLocations || [];
      const knownLocations = Array.isArray(rawLocs)
        ? rawLocs.map((l: any) => String(l?.name || "")).filter(Boolean)
        : [];
      return ok(validateBotScript(args?.script, { knownLocations, knownScripts }));
    }
    case "testRun": {
      const inst = botManager.getInstance(id);
      if (!inst?.runSteps || !inst.bot?.entity) return fail("机器人需在线才能试跑脚本");
      const steps = args?.steps;
      if (!Array.isArray(steps) || steps.length === 0 || steps.length > 2000) {
        return fail("试跑步骤数量无效（需 1-2000 步）");
      }
      if (!steps.every((s: any) => s && typeof s === "object" && typeof s.do === "string")) {
        return fail("试跑步骤格式无效（每步需含 do 字段）");
      }
      const label = String(args?.name || "试跑草稿").trim().slice(0, 80) || "试跑草稿";
      const res = inst.runSteps(steps, label, { draft: true });
      return res?.success ? ok({ started: true }) : fail(res?.error || "试跑启动失败");
    }
    case "trace": {
      const inst = botManager.getInstance(id);
      if (!inst) return fail("机器人不存在");
      return ok(inst.getScriptRuntimeSnapshot?.() ?? null);
    }
    default:
      return fail(`未知脚本操作: ${action}`);
  }
}
