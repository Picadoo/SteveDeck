import { botManager } from "../botManager";
import type { BotConfig, RulePack, WindowState } from "@mcbot/protocol";
import type { BotInstance } from "../types/botInstance";
import { maxHealthOf } from "../utils/botStats";
import { safeText } from "./safety";

// 物品/装备摘要助手（CJS 工具，引擎以 require 复用）
const { itemBrief, enchantNames, customName } = require("../utils/items");

/** 其他实体（怪/NPC/Boss）当前血量：优先 entity.health，否则按注册表/下标从元数据取。取不到返回 null */
function entityHealth(bot: any, e: any): number | null {
  if (typeof e?.health === "number") return e.health;
  const md = e?.metadata;
  if (md && typeof md === "object") {
    try {
      const keys = bot?.registry?.entitiesByName?.[e?.name]?.metadataKeys;
      if (Array.isArray(keys)) {
        const idx = keys.indexOf("health");
        if (idx >= 0 && typeof md[idx] === "number") return md[idx];
      }
    } catch {
      /* ignore */
    }
    if (typeof md[7] === "number") return md[7]; // 1.12.2 生物血量常在下标 7
    if (typeof md[6] === "number") return md[6];
  }
  return null;
}

/** 实体最大血量（服务器若下发了属性）；取不到返回 null */
function entityMaxHealth(e: any): number | null {
  try {
    const a = e?.attributes;
    if (a) {
      const x =
        a["minecraft:generic.max_health"] || a["generic.maxHealth"] || a["generic.max_health"];
      const v = x?.value;
      if (typeof v === "number" && v > 0) return v;
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** 把 ChatMessage / 字符串安全转成去色码纯文本，空则 null */
function txt(v: any): string | null {
  if (v == null) return null;
  try {
    if (typeof v === "string") return v.replace(/§./gi, "").trim() || null;
    if (typeof v.toString === "function") {
      const s = v.toString();
      if (typeof s === "string" && s !== "[object Object]")
        return s.replace(/§./gi, "").trim() || null;
    }
    // JSON 聊天组件 {text, extra}
    if (typeof v.text === "string" || Array.isArray(v.extra)) {
      const flat =
        (v.text || "") +
        (Array.isArray(v.extra)
          ? v.extra.map((e: any) => (typeof e === "string" ? e : (e?.text) || "")).join("")
          : "");
      const cleaned = flat.replace(/§./gi, "").trim();
      if (cleaned) return cleaned;
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** 同 txt，但保留 §/§x 颜色码（供前端 McText 彩色渲染，如 Tab 称号色）；空则 null */
function txtC(v: any): string | null {
  if (v == null) return null;
  try {
    if (typeof v === "string") return v.trim() || null;
    if (typeof v.toMotd === "function") {
      const s = v.toMotd();
      if (s) return String(s).trim() || null;
    }
    if (typeof v.toString === "function") {
      const s = v.toString();
      if (s && s !== "[object Object]") return s.trim() || null;
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** 取实体的自定义名牌（去色码），无则 null */
function entityCustomName(e: any): string | null {
  // 名牌：1.12.2 在 metadata[2]（mineflayer 不一定填 customName），其次 customName，最后 displayName 对象
  let src = e?.customName;
  if (src == null && e?.metadata) src = e.metadata[2];
  if (src == null && typeof e?.displayName === "object") src = e.displayName;
  return txt(src);
}

/** 视线水平朝向 → 方位+坐标轴（用 mineflayer 自身公式，确保与实际移动一致） */
function facingOf(yaw: number): string {
  const dx = -Math.sin(yaw);
  const dz = -Math.cos(yaw);
  if (Math.abs(dx) >= Math.abs(dz)) return dx > 0 ? "东 (+X)" : "西 (-X)";
  return dz > 0 ? "南 (+Z)" : "北 (-Z)";
}

/** timeOfDay(tick) → 白天/黄昏/夜晚/黎明 */
function dayPhase(t: number): string {
  const d = (((t || 0) % 24000) + 24000) % 24000;
  if (d < 12000) return "白天";
  if (d < 13800) return "黄昏";
  if (d < 22200) return "夜晚";
  return "黎明";
}

/** 当前状态效果（药水 buff/debuff）：名称 + 等级 + 剩余秒 + 是否负面 */
function effectsOf(bot: any, mcData: any): any[] {
  try {
    const eff = bot?.entity?.effects;
    if (!eff) return [];
    return Object.values(eff)
      .map((e: any) => {
        const info = mcData?.effects?.[e?.id];
        return {
          name: info?.displayName || info?.name || `effect_${e?.id}`,
          level: (e?.amplifier ?? 0) + 1, // amplifier 0 = I 级
          seconds: typeof e?.duration === "number" ? Math.round(e.duration / 20) : null,
          bad: info?.type === "bad",
        };
      })
      .filter((e: any) => e.name);
  } catch {
    return [];
  }
}

/** 实体是否敌对（按 minecraft-data 分类 kind） */
function isHostile(kind: any): boolean {
  return /hostile/i.test(String(kind || ""));
}

// bot.findBlocks 传入数值 ID 数组时可走 chunk palette 快速跳过整段 16×16×16 区块；
// 传函数谓词会为 16 格半径内上万个方块逐个 new Block() + 正则测试，每 3.5s 轮询一次极度烧 CPU 与 GC。
const signBlockIds = new WeakMap<object, number[]>();
const SIGN_SCAN_TTL_MS = 15_000;

function getSignBlockIds(bot: any, mcData: any): number[] | null {
  const blocks = mcData?.blocksArray || bot?.registry?.blocksArray;
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  const cached = signBlockIds.get(blocks);
  if (cached) return cached;
  const ids: number[] = [];
  for (const b of blocks) {
    if (b && typeof b.id === "number" && /sign/i.test(String(b.name || ""))) {
      ids.push(b.id);
    }
  }
  signBlockIds.set(blocks, ids);
  return ids;
}

/** 告示牌文字：优先新 API getSignText（兼容多版本），回退旧属性/方块实体 NBT（1.12.2 Text1-4 JSON） */
function signTextOf(block: any): string | null {
  if (!block) return null;
  const clean = (s: string) => s.replace(/§./g, "").replace(/\s+/g, " ").trim();
  try {
    if (typeof block.getSignText === "function") {
      const parts = block.getSignText();
      const t = clean([].concat(parts || []).filter(Boolean).join(" "));
      if (t) return t;
    }
  } catch { /* 回退 */ }
  try {
    if (block.signText) {
      const t = clean(String(block.signText));
      if (t) return t;
    }
  } catch { /* 回退 */ }
  try {
    const be = block.blockEntity;
    if (be) {
      const lines: string[] = [];
      for (const k of ["Text1", "Text2", "Text3", "Text4"]) {
        let v: any = be[k];
        if (v && typeof v === "object" && "value" in v) v = v.value; // nbt 包裹
        if (v == null) continue;
        const s = String(v);
        // 1.12.2 行内容是 JSON 聊天组件字符串
        const t2 = txt(s.startsWith("{") || s.startsWith("\"") ? safeJson(s) ?? s : s);
        if (t2) lines.push(t2);
      }
      const t = clean(lines.join(" "));
      if (t) return t;
    }
  } catch { /* 没有就算了 */ }
  return null;
}

function safeJson(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** 物品耐久百分比：有最大耐久时返回剩余百分比，否则 null */
function durabilityPct(item: any): number | null {
  if (!item) return null;
  try {
    const maxDur = item.maxDurability;
    if (typeof maxDur === "number" && maxDur > 0) {
      const used = item.durabilityUsed ?? 0;
      return Math.round(((maxDur - used) / maxDur) * 100);
    }
  } catch { /* ignore */ }
  return null;
}

/** 脚下/脚部/头部方块快照 */
function blockScan(bot: any): any {
  try {
    const pos = bot.entity.position;
    const below = bot.blockAt(pos.offset(0, -1, 0));
    const feet = bot.blockAt(pos);
    const head = bot.blockAt(pos.offset(0, 1, 0));
    const blockName = (b: any) => b?.name || "unknown";
    return {
      below: blockName(below),
      atFeet: blockName(feet),
      atHead: blockName(head),
      lightLevel: typeof feet?.light === "number" ? feet.light : (typeof feet?.skyLight === "number" ? feet.skyLight : null),
      biome: below?.biome?.name ?? null,
    };
  } catch {
    return null;
  }
}

function addNearest<Item extends { distance: number }>(items: Item[], item: Item, limit: number) {
  if (items.length === limit && items[limit - 1].distance <= item.distance) return;
  let index = items.length;
  while (index && items[index - 1].distance > item.distance) index--;
  items.splice(index, 0, item);
  if (items.length > limit) items.pop();
}

function promptActions(inst: BotInstance, cfg: BotConfig, clean: (value: unknown) => string) {
  const gui: { slot: number; name: string }[] = [];
  const ruleActions: { kind: string; label: string }[] = [];
  const labelOf = (value: unknown) => {
    const text = clean(value).replace(/§./g, "").trim();
    if (!text || text === "[已隐藏]" || text.length > 64 || /[\/\\@:\r\n]/.test(text)) return "";
    return text;
  };
  try {
    const window: WindowState | null = inst.getWindow?.();
    if (window && Array.isArray(window.slots)) {
      const size = window.inventoryStart ?? (window.slots.length > 36 ? window.slots.length - 36 : window.slots.length);
      for (let index = 0; index < Math.min(size, window.slots.length, 90) && gui.length < 12; index++) {
        const item = window.slots[index];
        const name = labelOf(item?.name);
        if (name) gui.push({ slot: index, name });
      }
    }
  } catch {}
  try {
    const { resolveRulePacksForBot } = require("../rulePacks/store");
    const active: RulePack[] = resolveRulePacksForBot(cfg);
    for (const pack of active) {
      for (const action of pack.quickActions || []) {
        if (!["script", "cmd", "mod_key"].includes(action.kind)) continue;
        const label = labelOf(action.label);
        if (label) ruleActions.push({ kind: action.kind, label });
        if (ruleActions.length === 12) break;
      }
      if (ruleActions.length === 12) break;
    }
  } catch {}
  return { ...(gui.length && { gui }), ...(ruleActions.length && { ruleActions }) };
}

export function buildObservation(id: string, forPrompt = false): any {
  const inst = botManager.getInstance(id);
  const cfg = botManager.getConfig(id);
  if (!cfg) return null;

  const bot = inst?.bot;
  // 显式带上 inst：TS 靠这个别名条件把后文的 inst 收窄为非空（bot 存在必然 inst 存在）
  // biome-ignore lint/complexity/useOptionalChain: 换成 bot?.entity 会断掉 TS 的别名收窄链（inst 变 possibly undefined）
  const online = !!(inst && bot && bot.entity);
  const secrets = [cfg.loginPassword || "", inst?.config?.password || "", cfg.host];
  const clean = (text: unknown) => safeText(typeof text === "string" ? text : "", forPrompt ? 160 : 512, secrets);
  const locations = inst?.savedLocations || cfg.settings?.savedLocations || [];

  const obs: any = {
    bot: { id: cfg.id, username: cfg.username, host: cfg.host, online },
    self: null,
    inventory: [],
    inventorySlots: { total: 36, empty: 36, used: 0 },
    nearbyPlayers: [],
    nearbyEntities: [],
    recentChat: forPrompt ? [] : botManager.getRecentChat(id).slice(-20).map(clean),
    recentOps: forPrompt ? [] : botManager.getRecentOps(id).slice(-20).map(clean),
    modules: inst
      ? {
          combat: !!inst.combatConfig?.enabled,
          fishing: !!inst.fishingActive,
          automine: !!inst.autoMineTask?.active,
          autofarm: !!inst.farmTask?.active,
          mobhunter: !!inst.mobHunterTask?.active,
          runningScript: inst._runningScript?.name || (inst._customJs ? `JS:${inst._customJs.name}` : null),
        }
      : {},
    savedLocations: locations.slice(0, forPrompt ? 24 : 128).map((location) => ({
      id: location.id, name: clean(location.name), x: location.x, y: location.y, z: location.z,
      dimension: location.dimension, stepCount: location.steps?.length ?? 0,
    })),
  };

  if (!online) return obs;
  if (forPrompt) Object.assign(obs, promptActions(inst, cfg, clean));

  const pos = bot.entity.position;
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const floorPos = (p: any) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });

  const slots = bot.inventory?.slots || [];
  const maxHp = maxHealthOf(bot);
  const vel = bot.entity.velocity;

  const blocks = blockScan(bot);

  obs.self = {
    pos: floorPos(pos),
    health: Math.round(bot.health),
    maxHealth: maxHp,
    healthPct: maxHp > 0 ? Math.round((bot.health / maxHp) * 100) : null,
    food: Math.round(bot.food),
    foodSaturation: Math.round(bot.foodSaturation ?? 0),
    oxygen: typeof bot.oxygenLevel === "number" && bot.oxygenLevel < 20 ? bot.oxygenLevel : null,
    xpLevel: bot.experience?.level ?? 0,
    xpProgress: Math.round((bot.experience?.progress ?? 0) * 100),
    ping: typeof bot.player?.ping === "number" ? bot.player.ping : null,
    heldItem: bot.heldItem?.name ?? null,
    equipment: {
      mainHand: itemBrief(bot.heldItem),
      offHand: itemBrief(slots[45]),
      head: itemBrief(slots[5]),
      chest: itemBrief(slots[6]),
      legs: itemBrief(slots[7]),
      feet: itemBrief(slots[8]),
    },
    equipmentDurability: forPrompt ? undefined : {
      mainHand: durabilityPct(bot.heldItem),
      offHand: durabilityPct(slots[45]),
      head: durabilityPct(slots[5]),
      chest: durabilityPct(slots[6]),
      legs: durabilityPct(slots[7]),
      feet: durabilityPct(slots[8]),
    },
    effects: effectsOf(bot, inst?.getMcData?.() ?? null),
    facing: facingOf(bot.entity.yaw ?? 0),
    yaw: r1(bot.entity.yaw ?? 0),
    pitch: r1(bot.entity.pitch ?? 0),
    onGround: !!bot.entity.onGround,
    inWater: !!bot.entity.isInWater,
    moving: vel ? Math.abs(vel.x) + Math.abs(vel.z) > 0.05 : false,
    vehicle: bot.vehicle ? bot.vehicle.name || bot.vehicle.displayName || "riding" : null,
    dimension: bot.game?.dimension ?? null,
    gameMode: bot.game?.gameMode ?? null,
    blocks,
  };

  try {
    const invItems = bot.inventory.items();
    obs.inventory = invItems.map((it: any) => {
      const custom = customName(it);
      const isRenamed = custom && custom.toLowerCase().replace(/ /g, "_") !== String(it.name).toLowerCase();
      return {
        slot: it.slot,
        name: isRenamed ? `${custom}(${it.name})` : custom || it.displayName || it.name,
        count: it.count,
        enchants: enchantNames(it),
        durabilityPct: forPrompt ? undefined : durabilityPct(it),
      };
    });
    // slot 9-44 = main inventory (36 slots)
    const mainSlots = bot.inventory.slots.filter((_: any, i: number) => i >= 9 && i <= 44);
    const emptyCount = mainSlots.filter((s: any) => !s).length;
    obs.inventorySlots = { total: 36, empty: emptyCount, used: 36 - emptyCount };
  } catch {
    /* ignore */
  }

  try {
    const others: any[] = [];
    const holograms: any[] = [];
    let hostileCount = 0;
    let nearest: { name: string; distance: number } | null = null;
    for (const key in bot.entities) {
      if (!Object.hasOwn(bot.entities, key)) continue;
      const e = bot.entities[key];
      if (!e?.position || e === bot.entity) continue;
      const d = e.position.distanceTo(pos);
      if (!Number.isFinite(d) || d > 48 || e.type === "object" || e.type === "orb" || e.type === "other") continue;
      const custom = clean(entityCustomName(e));
      if (e.name === "armor_stand" || /armor.?stand/i.test(String(e.name || e.kind || ""))) {
        if (custom && !forPrompt) addNearest(holograms, { text: custom, distance: r1(d), pos: floorPos(e.position) }, 12);
        continue;
      }
      const hp = forPrompt ? null : entityHealth(bot, e);
      const maxHp2 = forPrompt ? null : entityMaxHealth(e);
      const item = {
        type: e.type,
        entityId: e.id,
        id: e.name || null,
        name:
          custom ||
          clean(e.displayName) ||
          e.name ||
          e.kind ||
          "unknown",
        custom: !!custom,
        category: e.kind || null,
        hostile: isHostile(e.kind),
        health: hp != null ? Math.round(hp) : null,
        maxHealth: maxHp2 != null ? Math.round(maxHp2) : null,
        distance: r1(d),
        pos: floorPos(e.position),
      };
      if (e.type === "player" && e.username && e.username !== bot.username) {
        const realPlayer = !!(bot.players?.[e.username]);
        const cleanU = String(e.username).replace(/§./gi, "");
        const pd = txt(e.displayName);
        const npcCustom = custom;
        const isCitId = /^cit-[0-9a-f]+$/i.test(cleanU);
        let name = cleanU || e.username;
        let display: string | undefined = e.username !== cleanU ? e.username : pd && pd !== cleanU ? pd : undefined;
        if (isCitId) {
          name = npcCustom || (pd && pd !== cleanU ? pd : "") || "NPC";
          display = undefined;
        } else if (npcCustom && npcCustom !== cleanU) {
          name = npcCustom;
        }
        addNearest(obs.nearbyPlayers, {
          name: clean(name),
          display: display ? clean(display) : undefined,
          realPlayer,
          health: item.health,
          maxHealth: item.maxHealth,
          distance: item.distance,
          pos: item.pos,
        }, forPrompt ? 8 : 64);
      } else {
        if (item.hostile) {
          hostileCount++;
          if (!nearest || item.distance < nearest.distance) nearest = { name: item.name, distance: item.distance };
        }
        addNearest(others, item, forPrompt ? 10 : 20);
      }
    }
    obs.nearbyEntities = others;
    obs.holograms = holograms;
    obs.threats = { hostileCount, nearest };

    // 附近告示牌：16 格内扫 sign 方块读文字（路牌/规则牌/传送说明是 RPG 服的重要信息源）。
    // 性能优化：① 用预计算的数值 ID 数组走 palette 快路径；② 同整数坐标 15s 内复用缓存，静止挂机 0 开销。
    if (!forPrompt) try {
      const fp = floorPos(pos);
      const posKey = `${inst._connEpoch}:${inst._worldEpoch}:${bot.game?.dimension}:${fp.x},${fp.y},${fp.z}`;
      const nowMs = Date.now();
      const cached = inst._signScanCache;
      if (cached && cached.key === posKey && nowMs - cached.at < SIGN_SCAN_TTL_MS) {
        obs.signs = cached.signs;
      } else {
        const signIds = getSignBlockIds(bot, inst?.getMcData?.() ?? null);
        const signPosList = signIds?.length ? bot.findBlocks({ matching: signIds, maxDistance: 16, count: 10 }) : [];
        const signs: any[] = [];
        for (const sp of signPosList) {
          const blk = bot.blockAt(sp);
          const text = clean(signTextOf(blk));
          if (text) signs.push({ text, distance: r1(sp.distanceTo(pos)), pos: floorPos(sp) });
        }
        signs.sort((a, b) => a.distance - b.distance);
        obs.signs = signs.slice(0, 8);
        inst._signScanCache = { key: posKey, at: nowMs, signs: obs.signs };
      }
    } catch {
      obs.signs = [];
    }
  } catch {
    /* ignore */
  }

  if (!forPrompt) try {
    const sb = inst.getScoreboard?.();
    if (sb && (sb.items?.length || sb.sidebar?.length)) {
      const rows = (items: any[]) => items.slice(0, 20).map((item) => (
        typeof item === "string" ? clean(item) : {
          name: clean(item?.name), value: typeof item?.value === "number" ? item.value : clean(item?.value),
        }
      ));
      obs.scoreboard = {
        sidebarTitle: clean(sb.sidebarTitle),
        sidebar: Array.isArray(sb.sidebar) ? rows(sb.sidebar) : [],
        items: Array.isArray(sb.items) ? rows(sb.items) : undefined,
      };
    }
  } catch {
    /* ignore */
  }

  if (!forPrompt) try {
    const tl = bot.tablist || {};
    const bars = Object.values(bot.bossBars || {})
      .slice(0, 16)
      .map((b: any) => ({
        title: clean(txtC(b?.title)),
        progress: typeof b?.health === "number" ? b.health : typeof b?.progress === "number" ? b.progress : null,
      }))
      .filter((b: any) => b.title);
    const ab = inst._actionBar && Date.now() - inst._actionBar.at < 15000 ? inst._actionBar.text : null;
    obs.serverText = {
      world: bot.game?.dimension ?? null,
      tablistHeader: clean(txtC(tl.header)) || null,
      tablistFooter: clean(txtC(tl.footer)) || null,
      bossBars: bars,
      actionBar: clean(ab) || null,
    };
  } catch {
    /* ignore */
  }

  try {
    if (!forPrompt) {
      obs.playersDisplay = [];
      for (const key in bot.players) {
        const player = bot.players[key];
        const display = clean(txtC(player?.displayName));
        if (player?.username && display && display !== player.username) {
          obs.playersDisplay.push({ name: player.username, display });
          if (obs.playersDisplay.length === 12) break;
        }
      }
    }
  } catch {
    /* ignore */
  }

  try {
    obs.environment = {
      timeOfDay: dayPhase(bot.time?.timeOfDay),
      isDay: !!bot.time?.isDay,
      raining: !!bot.isRaining,
      thundering: (bot.thunderState ?? 0) > 0,
    };
  } catch {
    /* ignore */
  }

  // 一句话情景摘要——服务器友好口径：RPG 服的真实状态（血量/魔法/等级/金币）在
  // actionbar/计分板/Boss栏里，手持武器常是改了名的原版物品（stick 可能是把神器）。
  // 原版生命/饱食保留作兜底，但不再是唯一口径。
  try {
    const s = obs.self;
    const env = obs.environment;
    const t = obs.threats;
    const bl = s.blocks;
    const clip = (v: any, n: number) => {
      const str = String(v ?? "").replace(/\s+/g, " ").trim();
      return str.length > n ? `${str.slice(0, n)}…` : str;
    };
    // 手持：优先自定义名；确为改名物品时括注原版 id 便于对照（Stick→stick 这类大小写差异不算改名）
    const mh = s.equipment?.mainHand;
    const isRenamed = mh?.name && mh?.id && mh.name.toLowerCase().replace(/ /g, "_") !== String(mh.id).toLowerCase();
    const held = mh ? `手持${isRenamed ? `${clip(mh.name, 24)}(${mh.id})` : mh.name || mh.id}` : "";
    // summary 只放核心生存状态（一行看清死不死、危不危险、能不能继续挂）。
    // 计分板/Boss栏/HUD/actionbar 在 JSON 的 serverText/scoreboard 里已经有完整数据，
    // 不往 summary 里塞——AI 读 JSON 结构化数据比读一坨挤在一行的文字准确得多。
    obs.summary = [
      env ? `${env.timeOfDay}${env.raining ? "·雨" : ""}` : "",
      `生命${s.healthPct ?? "?"}% 饱食${s.food}`,
      s.effects?.length ? `效果:${s.effects.map((e: any) => `${e.name}${e.level}`).join(",")}` : "",
      t?.hostileCount
        ? `敌对${t.hostileCount}${t.nearest ? `(最近${t.nearest.name} ${t.nearest.distance}m)` : ""}`
        : "无敌对",
      obs.nearbyPlayers.length ? `玩家${obs.nearbyPlayers.length}` : "",
      held,
      bl ? `脚下${bl.below}` : "",
      `背包${obs.inventorySlots.used}/${obs.inventorySlots.total}`,
    ]
      .filter(Boolean)
      .join(" | ");
  } catch {
    /* ignore */
  }

  return obs;
}
