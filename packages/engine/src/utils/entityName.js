// 实体名牌解析共享工具。此前 mob_hunter 与 follow 各写一套、行为略有出入
// （follow 的展平不认 1.20.3+ NBT {value} 形态、不洗 {}" 残渣）——统一到功能更全的版本。


/** 洗 Minecraft § 格式码：§ 后任意字符都算码（含 §u/§j 等服务器自造码），匹配两侧都要洗。 */
function stripMcCodes(s) {
  return String(s == null ? '' : s).replace(/§./g, '');
}

/**
 * 展平聊天组件取纯文本，兼容三种形态（任一形态可嵌套）：
 * 纯字符串、JSON 组件({text,extra})、NBT 解码形态({type,value} 包一层，1.20.3+ 协议的实体元数据)。
 */
function flattenChatComponent(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(flattenChatComponent).join('');
  if (typeof node === 'object') {
    if ('value' in node) {
      return typeof node.value === 'object' ? flattenChatComponent(node.value) : String(node.value);
    }
    let s = node.text != null ? flattenChatComponent(node.text) : '';
    if (node.extra != null) s += flattenChatComponent(node.extra);
    return s;
  }
  return '';
}

/**
 * 解析实体元数据或自定义名文本（支持纯文本、JSON 组件字符串、组件对象、NBT 包裹对象），并清洗 § 色码。
 */
function parseMetadataText(raw) {
  if (raw == null) return '';
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        return stripMcCodes(flattenChatComponent(parsed)).trim();
      } catch (_e) {
        return stripMcCodes(raw).replace(/[{}"]/g, '').trim();
      }
    }
    return stripMcCodes(raw).trim();
  }
  if (typeof raw === 'object') {
    return stripMcCodes(flattenChatComponent(raw)).trim();
  }
  return '';
}

/**
 * 仅提取实体真实的自定义名牌/全息文本（不回退到 armor_stand/zombie 等实体类型名）。
 * 过滤空串与 Citizens 占位符 `CIT-xxxx`，取不到返回 ''。
 */
function extractCustomEntityName(entity) {
  if (!entity) return '';
  const isClean = (s) => s && !/^cit-[0-9a-f]+$/i.test(s);
  try {
    const meta2 = parseMetadataText(entity.metadata?.[2]);
    if (isClean(meta2)) return meta2;
  } catch (_e) { /* ignore */ }
  try {
    if (String(entity.name || '').toLowerCase() === 'text_display') {
      const meta23 = parseMetadataText(entity.metadata?.[23]);
      if (isClean(meta23)) return meta23;
    }
  } catch (_e) { /* ignore */ }
  try {
    const custom = parseMetadataText(entity.customName);
    if (isClean(custom)) return custom;
  } catch (_e) { /* ignore */ }
  try {
    if (typeof entity.displayName === 'object' && entity.displayName !== null) {
      let disp = parseMetadataText(entity.displayName);
      if (!disp && typeof entity.displayName.toString === 'function') {
        const str = entity.displayName.toString();
        if (str && str !== '[object Object]') disp = stripMcCodes(str).trim();
      }
      if (isClean(disp)) return disp;
    }
  } catch (_e) { /* ignore */ }
  return '';
}

/**
 * 实体显示名：metadata[2] 名牌（字符串/组件）→ customName/displayName/类型名，统一洗码。
 * fallback：取不到任何名字时的返回值（mob_hunter 用 'unknown'、follow 用 ''）。
 */
function entityDisplayName(entity, fallback = '') {
  if (!entity) return fallback;
  try {
    const cleaned = parseMetadataText(entity.metadata?.[2]);
    if (cleaned) return cleaned;
  } catch (_e) { /* ignore */ }
  return stripMcCodes(entity.customName || entity.displayName || entity.name || '').trim() || fallback;
}

/** 盔甲架判定（低版本 type 可能不是 object，按名字/种类匹配） */
function isArmorStand(e) {
  return !!(e && /armor.?stand/i.test(String(e.name || e.kind || '')));
}

/**
 * RPG 全息名牌联想：怪物名字常挂在头顶的隐形盔甲架上，怪本体没有 CustomName。
 * stands = [{ pos, name }]。命中条件：头顶 1.6 格水平半径内、脚下 -0.5 到 maxDy 格高，优先取水平最近且高度贴合的条目。
 */
function hologramNameFor(entity, stands) {
  if (!entity?.position || !Array.isArray(stands) || stands.length === 0) return null;
  const maxDy = Math.max(3.2, (Number(entity.height) || 0) + 1.6);
  const idealDy = (Number(entity.height) || 1.8) + 0.35;
  let best = null;
  let bestDistSq = Infinity;
  let bestDyDiff = Infinity;
  for (const h of stands) {
    if (!h?.pos || !h.name) continue;
    const dx = h.pos.x - entity.position.x;
    const dz = h.pos.z - entity.position.z;
    const dy = h.pos.y - entity.position.y;
    const distSq = dx * dx + dz * dz;
    if (distSq > 1.6 * 1.6 || dy <= -0.5 || dy >= maxDy) continue;
    const dyDiff = Math.abs(dy - idealDy);
    if (
      best === null ||
      distSq < bestDistSq - 0.05 ||
      (Math.abs(distSq - bestDistSq) <= 0.05 && dyDiff < bestDyDiff)
    ) {
      best = h.name;
      bestDistSq = distSq;
      bestDyDiff = dyDiff;
    }
  }
  return best;
}

const HOLOGRAM_CELL_SIZE = 2;

class HologramIndex {
  stands = [];
  cells = [];
  lookup;

  setStand(index, pos, name) {
    const cellX = Math.floor(pos.x / HOLOGRAM_CELL_SIZE);
    const cellZ = Math.floor(pos.z / HOLOGRAM_CELL_SIZE);
    const offset = index * 2;
    if (this.cells[offset] !== cellX || this.cells[offset + 1] !== cellZ) {
      this.lookup = undefined;
      this.cells[offset] = cellX;
      this.cells[offset + 1] = cellZ;
    }
    const previous = this.stands[index];
    if (previous) {
      previous.pos = pos;
      previous.name = name;
    } else this.stands.push({ pos, name });
  }

  truncate(count) {
    if (count === this.stands.length) return;
    this.stands.length = count;
    this.cells.length = count * 2;
    this.lookup = undefined;
  }

  getLookup() {
    if (this.lookup) return this.lookup;
    if (!this.stands.length) this.lookup = () => '';
    else if (this.stands.length <= 16) this.lookup = entity => hologramNameFor(entity, this.stands) || '';
    else {
      const candidates = new Map();
      for (let index = 0; index < this.stands.length; index++) {
        const cellX = this.cells[index * 2];
        const cellZ = this.cells[index * 2 + 1];
        const stand = this.stands[index];
        for (let deltaX = -1; deltaX <= 1; deltaX++) {
          for (let deltaZ = -1; deltaZ <= 1; deltaZ++) {
            const key = `${cellX + deltaX},${cellZ + deltaZ}`;
            const bucket = candidates.get(key);
            if (bucket) bucket.push(stand);
            else candidates.set(key, [stand]);
          }
        }
      }
      this.lookup = entity => {
        const cellX = Math.floor(entity.position.x / HOLOGRAM_CELL_SIZE);
        const cellZ = Math.floor(entity.position.z / HOLOGRAM_CELL_SIZE);
        const nearby = candidates.get(`${cellX},${cellZ}`);
        return nearby ? hologramNameFor(entity, nearby) || '' : '';
      };
    }
    return this.lookup;
  }
}

module.exports = { stripMcCodes, flattenChatComponent, entityDisplayName, extractCustomEntityName, isArmorStand, hologramNameFor, HologramIndex };
