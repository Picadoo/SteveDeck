import { extractCustomEntityName, HologramIndex, isArmorStand, stripMcCodes } from "../utils/entityName";

// 忽略的纯装饰/噪音实体
export const IGNORED_ENTITIES = new Set([
  "armor_stand",
  "experience_orb",
  "area_effect_cloud",
  "item_frame",
  "glow_item_frame",
  "painting",
  "marker",
  "text_display",
  "block_display",
  "item_display",
]);

export const HOSTILE_HINTS = [
  "zombie",
  "skeleton",
  "creeper",
  "spider",
  "enderman",
  "witch",
  "slime",
  "phantom",
  "drowned",
  "pillager",
  "vindicator",
  "ravager",
  "blaze",
  "ghast",
  "piglin",
  "hoglin",
  "warden",
  "wither",
  "dragon",
  "shulker",
  "guardian",
  "magma",
  "silverfish",
  "vex",
];

export const PASSIVE_HINTS = [
  "cow",
  "pig",
  "sheep",
  "chicken",
  "villager",
  "horse",
  "donkey",
  "wolf",
  "cat",
  "ocelot",
  "rabbit",
  "fox",
  "bee",
  "turtle",
  "squid",
  "dolphin",
  "iron_golem",
  "snow_golem",
  "allay",
  "axolotl",
  "goat",
  "frog",
  "camel",
  "llama",
  "panda",
  "parrot",
];

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// 实体类别编码（供前端按类型选造型/配色）
// 0=player, 1=hostile, 2=passive, 3=item, 4=other
const kindsByName = new Map<string, number>();

export function classifyEntity(e: any): number {
  return classifyNamedEntity(e, String(e?.name || "").toLowerCase());
}

function classifyNamedEntity(e: any, name: string): number {
  if (e?.type === "player" || name === "player") return 0;
  if (name === "item" || e?.type === "object" || e?.displayName === "Item") return 3;
  const cached = kindsByName.get(name);
  if (cached !== undefined) return cached;
  const kind = HOSTILE_HINTS.some((hint) => name.includes(hint)) ? 1
    : PASSIVE_HINTS.some((hint) => name.includes(hint)) ? 2 : 4;
  if (name.length <= 128) setBoundedCache(kindsByName, name, kind);
  return kind;
}

export interface TrackedEntityState {
  lastSeen?: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  kind: number;
  w: number;
  h: number;
  name: string;
  hasSkin: number;
  skinLookupName: string;
}

export interface EntitySyncState {
  sequence?: number;
  holograms?: HologramIndex;
  knownEntities: Map<number, TrackedEntityState>;
  uuidNameCache: Map<string, string>;
  uuidSkinNameCache: Map<string, string>;
}

export type ViewerEntityTuple = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  string,
  number,
  string?,
];

export function createEntitySyncState(): EntitySyncState {
  return {
    knownEntities: new Map(),
    uuidNameCache: new Map(),
    uuidSkinNameCache: new Map(),
  };
}

function setBoundedCache<K, V>(map: Map<K, V>, key: K, val: V, limit = 512): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

type HologramStand = { pos: { x: number; y: number; z: number }; name: string };

const standNames = new WeakMap<object, { raw: string; name: string }>();

function readStandName(entity: any, type: string): string {
  try {
    const raw = entity.metadata?.[2];
    if (typeof raw === "string" && raw.length <= 1024 && type !== "text_display" &&
        entity.customName == null && typeof entity.displayName !== "object") {
      const cached = standNames.get(entity);
      if (cached?.raw === raw) return cached.name;
      const name = extractCustomEntityName(entity);
      standNames.set(entity, { raw, name });
      return name;
    }
  } catch {}
  return extractCustomEntityName(entity);
}

/**
 * 收集附近真正带有自定义名牌的全息文字实体（盔甲架 / text_display / 药水云）。
 * - 水平半径比实体视距多留 4 格缓冲，防止边缘实体的头顶全息先被裁剪；
 * - 严格使用 extractCustomEntityName，杜绝无名盔甲架误产出 "Armor Stand"。
 */
export function collectHologramStands(
  rawEntities: any[],
  selfEntity: any,
  selfPos: { x: number; z: number },
  maxDistSq: number,
  cache = new HologramIndex(),
): HologramStand[] {
  const standMaxDistSq = (Math.sqrt(maxDistSq) + 4) ** 2;
  let count = 0;
  for (const ent of rawEntities) {
    if (!ent || ent === selfEntity || !ent.position) continue;
    const ename = String(ent.name || "").toLowerCase();
    if (!isArmorStand(ent) && ename !== "text_display" && ename !== "area_effect_cloud") continue;
    const dx = ent.position.x - selfPos.x;
    const dz = ent.position.z - selfPos.z;
    if (dx * dx + dz * dz > standMaxDistSq) continue;
    const sn = readStandName(ent, ename);
    if (!sn || /^armor[\s_]?stand$/i.test(sn)) continue;
    cache.setStand(count++, ent.position, sn);
  }
  cache.truncate(count);
  return cache.stands;
}

/**
 * 同步视距内实体快照与增量变化：
 * - 修复「走远再走近名牌消失」：metadata / 头顶全息盔甲架晚于实体生成到达，或名字动态变化时，自动重新下发全量 `added` 元组；
 * - Citizens NPC 在客户端离开视野时服务器常下发 player_info 移除，导致回来时失去 username/皮肤；按 UUID 短期记忆最后解析到的真实名牌与皮肤键，既可瞬间恢复，又会在新全息到达时覆盖更新。
 */
export function syncViewerEntities(
  state: EntitySyncState,
  rawEntities: any[],
  selfEntity: any,
  maxDistSq: number,
  hasSkinFor: (username: string) => boolean,
  frameTick = 0,
): {
  added: ViewerEntityTuple[];
  moved: Array<[number, number, number, number, number]>;
  removed: number[];
} {
  const p = selfEntity?.position;
  if (!p) return { added: [], moved: [], removed: [] };

  const index = state.holograms ??= new HologramIndex();
  collectHologramStands(rawEntities, selfEntity, p, maxDistSq, index);
  const lookupHologram = index.getLookup();
  const added: ViewerEntityTuple[] = [];
  const moved: Array<[number, number, number, number, number]> = [];
  const sequence = state.sequence = (state.sequence ?? 0) + 1;

  for (const ent of rawEntities) {
    if (!ent || ent === selfEntity || !ent.position) continue;
    const ename = String(ent.name || "").toLowerCase();
    if (IGNORED_ENTITIES.has(ename)) continue;

    const dx = ent.position.x - p.x;
    const dz = ent.position.z - p.z;
    const distSq = dx * dx + dz * dz;
    if (distSq > maxDistSq) continue;

    const id = Number(ent.id);
    if (!Number.isFinite(id)) continue;

    const ex = round2(ent.position.x);
    const ey = round2(ent.position.y);
    const ez = round2(ent.position.z);
    const eyaw = round3(ent.yaw || 0);
    const kind = classifyNamedEntity(ent, ename);
    const w = round2(Number(ent.width) || (kind === 3 ? 0.35 : 0.6));
    const h = round2(Number(ent.height) || (kind === 3 ? 0.35 : 1.8));
    const uuid = typeof ent.uuid === "string" && ent.uuid ? ent.uuid : "";

    let skinLookupName = kind === 0 ? String(ent.username || "") : "";
    if (kind === 0 && !skinLookupName && uuid) {
      skinLookupName = state.uuidSkinNameCache.get(uuid) || "";
    }
    const hasSkin = kind === 0 && skinLookupName && hasSkinFor(skinLookupName) ? 1 : 0;
    if (hasSkin && ent.username && uuid) {
      setBoundedCache(state.uuidSkinNameCache, uuid, skinLookupName);
    }

    let displayName = "";
    const holo = kind !== 3 ? lookupHologram(ent) : "";
    const custom = kind !== 3 ? extractCustomEntityName(ent) : "";

    if (kind === 0) {
      const rawUser = stripMcCodes(String(ent.username || "")).trim();
      const cleanUser = /^cit-[0-9a-f]+$/i.test(rawUser) ? "" : rawUser;
      const freshName = (holo || custom || cleanUser).slice(0, 32);
      if (freshName) {
        if (uuid) setBoundedCache(state.uuidNameCache, uuid, freshName);
        displayName = freshName;
      } else {
        displayName = ((uuid && state.uuidNameCache.get(uuid)) || "NPC").slice(0, 32);
      }
    } else if (kind !== 3) {
      const freshName = (holo || custom).slice(0, 32);
      if (freshName) {
        if (uuid) setBoundedCache(state.uuidNameCache, uuid, freshName);
        displayName = freshName;
      } else {
        displayName = ((uuid && state.uuidNameCache.get(uuid)) || (ename === "villager" ? "村民" : "")).slice(0, 32);
      }
    }

    const prev = state.knownEntities.get(id);
    if (
      !prev ||
      prev.name !== displayName ||
      prev.hasSkin !== hasSkin ||
      prev.skinLookupName !== skinLookupName ||
      prev.kind !== kind ||
      prev.w !== w ||
      prev.h !== h
    ) {
      state.knownEntities.set(id, {
        lastSeen: sequence,
        x: ex,
        y: ey,
        z: ez,
        yaw: eyaw,
        kind,
        w,
        h,
        name: displayName,
        hasSkin,
        skinLookupName,
      });
      const tuple: ViewerEntityTuple = [id, kind, ex, ey, ez, eyaw, w, h, displayName, hasSkin];
      if (hasSkin && skinLookupName && skinLookupName !== displayName) {
        tuple.push(skinLookupName);
      }
      added.push(tuple);
    } else {
      prev.lastSeen = sequence;
      // > 24 格远处实体降频至 5Hz 并放宽微动阈值，省出 40%+ 实体增量流量
      const isDistant = distSq > 24 * 24;
      if (isDistant && (frameTick & 1) !== 0) continue;
      const posEps = isDistant ? 0.12 : 0.03;
      const yawEps = isDistant ? 0.15 : 0.05;
      if (
        Math.abs(ex - prev.x) >= posEps ||
        Math.abs(ey - prev.y) >= posEps ||
        Math.abs(ez - prev.z) >= posEps ||
        Math.abs(eyaw - prev.yaw) >= yawEps
      ) {
        prev.x = ex;
        prev.y = ey;
        prev.z = ez;
        prev.yaw = eyaw;
        moved.push([id, ex, ey, ez, eyaw]);
      }
    }
  }

  const removed: number[] = [];
  for (const [id, tracked] of state.knownEntities) {
    if (tracked.lastSeen !== sequence) {
      state.knownEntities.delete(id);
      removed.push(id);
    }
  }

  return { added, moved, removed };
}
