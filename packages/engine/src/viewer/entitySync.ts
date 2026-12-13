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
type EntityType = { name: string; kind: number; hologram: boolean };
const typesByName = new Map<string, EntityType>();

function entityType(entity: any): EntityType {
  const raw = String(entity?.name || "");
  const cached = typesByName.get(raw);
  if (cached) return cached;
  const name = raw.toLowerCase();
  const hologram = name === "text_display" || name === "area_effect_cloud" || (!!name && isArmorStand(entity));
  const type = { name, kind: kindForName(name), hologram };
  if (raw.length <= 128) setBoundedCache(typesByName, raw, type);
  return type;
}

function kindForName(name: string): number {
  if (HOSTILE_HINTS.some((hint) => name.includes(hint))) return 1;
  if (PASSIVE_HINTS.some((hint) => name.includes(hint))) return 2;
  return 4;
}

export function classifyEntity(e: any): number {
  return classifyNamedEntity(e, entityType(e));
}

function classifyNamedEntity(entity: any, type: EntityType): number {
  if (entity?.type === "player" || type.name === "player") return 0;
  if (type.name === "item" || entity?.type === "object" || entity?.displayName === "Item") return 3;
  return type.kind;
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
  uuidNameWrites?: UuidWrites;
  uuidSkinNameWrites?: UuidWrites;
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

const CACHE_LIMIT = 512;

function setBoundedCache<K, V>(map: Map<K, V>, key: K, val: V): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= CACHE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

class UuidWrites {
  private entries: string[] = [];
  private size = 0;

  beginFrame(): void {
    if (!this.size) return;
    this.entries.length = 0;
    this.size = 0;
  }

  add(uuid: string, value: string): void {
    this.entries[this.size++] = uuid;
    this.entries[this.size++] = value;
  }

  private matchesCacheSuffix(cache: Map<string, string>, start: number): boolean {
    let skip = cache.size - (this.size - start) / 2;
    if (skip < 0) return false;
    for (const uuid of cache.keys()) {
      if (skip-- > 0) continue;
      if (uuid !== this.entries[start]) return false;
      start += 2;
    }
    return true;
  }

  flush(cache: Map<string, string>, endOfFrame = false): void {
    const size = this.size;
    if (endOfFrame && this.entries.length !== size) this.entries.length = size;
    if (!size) return;
    const start = Math.max(0, size - CACHE_LIMIT * 2);
    if ((endOfFrame || cache.size <= size) && this.matchesCacheSuffix(cache, start)) {
      for (let index = start; index < size; index += 2) {
        const uuid = this.entries[index];
        const value = this.entries[index + 1];
        if (cache.get(uuid) !== value) cache.set(uuid, value);
      }
    } else {
      for (let index = 0; index < size; index += 2) {
        setBoundedCache(cache, this.entries[index], this.entries[index + 1]);
      }
    }
    this.entries.fill("", 0, size);
    this.size = 0;
  }

  lookup(cache: Map<string, string>, uuid: string): string {
    if (this.size) this.flush(cache);
    return cache.get(uuid) || "";
  }
}

type HologramStand = { pos: { x: number; y: number; z: number }; name: string };

const parsedNames = new WeakMap<object, { raw: string; name: string }>();
const defaultStandName = /^armor[\s_]?stand$/i;
const citizensName = /^cit-[0-9a-f]+$/i;
const DISPLAY_NAME_LIMIT = 32;

function compactDisplayName(name: string, previous?: string): string {
  if (name.length <= DISPLAY_NAME_LIMIT) return name;
  if (previous?.length === DISPLAY_NAME_LIMIT && name.startsWith(previous)) return previous;
  return name.slice(0, DISPLAY_NAME_LIMIT).split("").join("");
}

function readCustomName(entity: any, type: string): string {
  try {
    const meta = entity.metadata?.[2];
    const text = type === "text_display" ? entity.metadata?.[23] : undefined;
    const custom = entity.customName;
    const display = entity.displayName;
    if (display == null || typeof display !== "object") {
      const raw = meta ?? text ?? custom;
      if (raw == null) return "";
      const sources = Number(meta != null) + Number(text != null) + Number(custom != null);
      if (sources === 1 && typeof raw === "string" && raw.length <= 1024) {
        const cached = parsedNames.get(entity);
        if (cached?.raw === raw) return cached.name;
        const name = extractCustomEntityName(entity);
        if (cached) {
          cached.raw = raw;
          cached.name = name;
        } else parsedNames.set(entity, { raw, name });
        return name;
      }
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
    if (!ent || ent === selfEntity) continue;
    const position = ent.position;
    if (!position) continue;
    const dx = position.x - selfPos.x;
    const dz = position.z - selfPos.z;
    if (dx * dx + dz * dz > standMaxDistSq) continue;
    const type = entityType(ent);
    if (!type.hologram && (type.name || !isArmorStand(ent))) continue;
    const sn = readCustomName(ent, type.name);
    if (!sn || defaultStandName.test(sn)) continue;
    cache.setStand(count++, position, sn);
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
  const lookupHologram = index.stands.length ? index.getLookup() : undefined;
  const added: ViewerEntityTuple[] = [];
  const moved: Array<[number, number, number, number, number]> = [];
  const sequence = state.sequence = (state.sequence ?? 0) + 1;
  const nameWrites = state.uuidNameWrites ??= new UuidWrites();
  const skinWrites = state.uuidSkinNameWrites ??= new UuidWrites();
  nameWrites.beginFrame();
  skinWrites.beginFrame();
  let seen = 0;

  for (const ent of rawEntities) {
    if (!ent || ent === selfEntity) continue;
    const position = ent.position;
    if (!position) continue;
    const dx = position.x - p.x;
    const dz = position.z - p.z;
    const distSq = dx * dx + dz * dz;
    if (distSq > maxDistSq) continue;
    const type = entityType(ent);
    const ename = type.name;
    if (IGNORED_ENTITIES.has(ename)) continue;

    const id = Number(ent.id);
    if (!Number.isFinite(id)) continue;

    const prev = state.knownEntities.get(id);
    const kind = classifyNamedEntity(ent, type);
    const w = round2(Number(ent.width) || (kind === 3 ? 0.35 : 0.6));
    const h = round2(Number(ent.height) || (kind === 3 ? 0.35 : 1.8));
    let skinLookupName = "";
    let hasSkin = 0;
    let displayName = "";
    if (kind !== 3) {
      const uuid = typeof ent.uuid === "string" ? ent.uuid : "";
      let username = "";
      if (kind === 0) {
        username = String(ent.username || "");
        skinLookupName = username || (uuid && skinWrites.lookup(state.uuidSkinNameCache, uuid));
        if (skinLookupName && hasSkinFor(skinLookupName)) {
          hasSkin = 1;
          if (username && uuid) skinWrites.add(uuid, username);
        }
      }
      displayName = lookupHologram?.(ent) || readCustomName(ent, ename);
      if (!displayName && username) {
        const cleanUser = (username.includes("§") ? stripMcCodes(username) : username).trim();
        if (!citizensName.test(cleanUser)) displayName = cleanUser;
      }
      if (displayName) {
        displayName = compactDisplayName(displayName, prev?.name);
        if (uuid) nameWrites.add(uuid, displayName);
      } else {
        displayName = (uuid && nameWrites.lookup(state.uuidNameCache, uuid)) || (kind === 0 ? "NPC" : ename === "villager" ? "村民" : "");
      }
    }

    if (prev?.lastSeen !== sequence) seen++;
    const changed =
      !prev ||
      prev.name !== displayName ||
      prev.hasSkin !== hasSkin ||
      prev.skinLookupName !== skinLookupName ||
      prev.kind !== kind ||
      prev.w !== w ||
      prev.h !== h;
    const isDistant = distSq > 24 * 24;
    if (prev) {
      prev.lastSeen = sequence;
      if (!changed && isDistant && (frameTick & 1) !== 0) continue;
    }
    const ex = round2(position.x);
    const ey = round2(position.y);
    const ez = round2(position.z);
    const eyaw = round3(ent.yaw || 0);
    if (changed) {
      if (prev) {
        prev.kind = kind;
        prev.w = w;
        prev.h = h;
        prev.name = displayName;
        prev.hasSkin = hasSkin;
        prev.skinLookupName = skinLookupName;
      } else {
        state.knownEntities.set(id, {
          lastSeen: sequence, x: ex, y: ey, z: ez, yaw: eyaw, kind, w, h, name: displayName, hasSkin, skinLookupName,
        });
      }
      const tuple: ViewerEntityTuple = [id, kind, ex, ey, ez, eyaw, w, h, displayName, hasSkin];
      if (hasSkin && skinLookupName && skinLookupName !== displayName) {
        tuple.push(skinLookupName);
      }
      added.push(tuple);
    } else {
      const posEps = isDistant ? 0.12 : 0.03;
      const yawEps = isDistant ? 0.15 : 0.05;
      if (!(
        Math.abs(ex - prev.x) >= posEps ||
        Math.abs(ey - prev.y) >= posEps ||
        Math.abs(ez - prev.z) >= posEps ||
        Math.abs(eyaw - prev.yaw) >= yawEps
      )) continue;
      moved.push([id, ex, ey, ez, eyaw]);
    }
    if (prev) {
      prev.x = ex;
      prev.y = ey;
      prev.z = ez;
      prev.yaw = eyaw;
    }
  }

  nameWrites.flush(state.uuidNameCache, true);
  skinWrites.flush(state.uuidSkinNameCache, true);
  const removed: number[] = [];
  if (seen === 0 && state.knownEntities.size) {
    for (const id of state.knownEntities.keys()) removed.push(id);
    state.knownEntities.clear();
  } else if (seen < state.knownEntities.size) {
    state.knownEntities.forEach((tracked, id) => {
      if (tracked.lastSeen !== sequence) {
        state.knownEntities.delete(id);
        removed.push(id);
      }
    });
  }

  return { added, moved, removed };
}
