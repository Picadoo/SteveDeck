const { createRequire } = require('node:module');
const { Vec3 } = require('vec3');

const SECTION = 4096;
const LIMIT = 512;
const FLAGS = 9;
const DATA = FLAGS + SECTION;
const HITS = DATA + 2048 + 1;
const WORDS = HITS + SECTION + LIMIT;
const reference = (bot, options) => bot.findBlocks(options);

function scanSection(packet) {
    const bits = packet[0];
    const baseX = packet[1] | 0;
    const baseY = packet[2] | 0;
    const baseZ = packet[3] | 0;
    const radiusSquared = packet[4];
    const sectionKey = packet[5] << 12;
    const limit = packet[6];
    let size = packet[7];
    const shift = packet[8];
    const mask = (1 << bits) - 1;
    for (let index = 0; index < SECTION; index++) {
        const bit = index * bits;
        const word = DATA + (bit >>> 5);
        const offset = bit & 31;
        let value = packet[word] >>> offset;
        if (offset + bits > 32) value |= packet[word + 1] << (32 - offset);
        if (!packet[FLAGS + ((value & mask) >>> shift)]) continue;
        const localX = index & 15;
        const localY = index >>> 8;
        const localZ = (index >>> 4) & 15;
        const distance = (baseX + localX) ** 2 + (baseY + localY) ** 2 + (baseZ + localZ) ** 2;
        if (distance > radiusSquared) continue;
        packet[HITS + size++] = (distance << 20) | sectionKey | (localX << 8) | (localY << 4) | localZ;
    }
    if (size > limit) packet.subarray(HITS, HITS + size).sort();
    packet[7] = Math.min(limit, size);
    return true;
}

function search(bot, options, Iterator, scan, packet) {
    const { matching, maxDistance, count } = options;
    const point = bot.entity.position.floored();
    if (![point.x, point.y, point.z].every(Number.isSafeInteger)) return null;
    const start = new Vec3(Math.floor(point.x / 16), Math.floor(point.y / 16), Math.floor(point.z / 16));
    const iterator = new Iterator(start, Math.ceil((maxDistance + 8) / 16));
    const visited = new Set();
    const sections = [];
    let layer = 0;
    let next = start;
    packet[4] = maxDistance * maxDistance;
    packet[6] = count;
    packet[7] = 0;
    while (next) {
        const key = next.toString();
        if (next.y >= 0 && next.y < 16 && !visited.has(key)) {
            visited.add(key);
            const column = bot.world.getColumn(next.x, next.z);
            const section = column?.sections?.[next.y];
            if (column && !Array.isArray(column.sections)) return null;
            if (section) {
                const { data, palette } = section;
                const bits = data?.bitsPerValue;
                if (data?.capacity !== SECTION || !Number.isInteger(bits) || bits < 4 || bits > 16 ||
                    !(data.data instanceof Uint32Array) || data.data.length !== bits * 128 ||
                    typeof section.getBlock !== 'function') return null;
                let present = false;
                if (palette === null) {
                    packet[8] = 4;
                    packet.fill(0, FLAGS, DATA);
                    for (const id of matching) packet[FLAGS + id] = 1;
                    present = true;
                } else {
                    if (!Array.isArray(palette) || bits > 8 || !palette.length || palette.length > (1 << bits)) return null;
                    packet[8] = 0;
                    packet.fill(0, FLAGS, FLAGS + (1 << bits));
                    for (let index = 0; index < palette.length; index++) {
                        const state = palette[index];
                        if (!Number.isInteger(state) || state < 0 || state > 65535) return null;
                        if (matching.includes(state >>> 4)) {
                            packet[FLAGS + index] = 1;
                            present = true;
                        }
                    }
                }
                if (present) {
                    if (sections.length >= 256) return null;
                    packet[0] = bits;
                    packet[1] = next.x * 16 - point.x;
                    packet[2] = next.y * 16 - point.y;
                    packet[3] = next.z * 16 - point.z;
                    packet[5] = sections.length;
                    sections.push(next);
                    packet.set(data.data, DATA);
                    if (!scan(packet) || packet[7] > count) return null;
                }
            }
        }
        if (layer !== iterator.apothem && packet[7] >= count) break;
        layer = iterator.apothem;
        next = iterator.next();
    }
    const keys = packet.subarray(HITS, HITS + packet[7]).sort();
    return Array.from(keys, key => {
        const section = sections[(key >>> 12) & 255];
        return new Vec3(section.x * 16 + ((key >>> 8) & 15), section.y * 16 + ((key >>> 4) & 15),
            section.z * 16 + (key & 15));
    });
}

function createBlockSearch(mode) {
    if (mode !== 'js' && mode !== 'rust') return Object.assign(reference, { backend: 'mineflayer' });
    let Iterator;
    try {
        Iterator = createRequire(require.resolve('mineflayer'))('prismarine-world').iterators.OctahedronIterator;
    } catch {
        return createBlockSearch('mineflayer');
    }
    let scan = scanSection;
    if (mode === 'rust') {
        try {
            const native = require(`../../native/block-scan/${process.platform}-${process.arch}.node`);
            if (typeof native === 'function') scan = packet => native(packet.buffer) === packet.buffer;
        } catch {}
    }
    let spare;
    function find(bot, options) {
        const { matching, maxDistance, count } = options;
        if (!/^1\.12(?:\.[12])?$/.test(bot.version) || bot.game?.minY !== 0 || bot.game.height !== 256 ||
            !bot.entity?.position?.floored || !bot.world?.getColumn || options.point || options.useExtraInfo ||
            !Array.isArray(matching) || !matching.length || matching.length > 256 ||
            !matching.every(id => Number.isInteger(id) && id > 0 && id < SECTION) ||
            !Number.isInteger(count) || count < 1 || count > LIMIT ||
            !Number.isInteger(maxDistance) || maxDistance < 1 || maxDistance > 63) return reference(bot, options);
        const packet = spare || new Uint32Array(WORDS);
        spare = undefined;
        let result;
        try {
            result = search(bot, options, Iterator, scan, packet);
        } catch {
            result = null;
        } finally {
            spare = packet;
        }
        return result ?? reference(bot, options);
    }
    return Object.assign(find, { backend: scan === scanSection ? 'js' : 'rust' });
}

let active;
function findBlocks(bot, options) {
    active ??= createBlockSearch(process.env.STEVEDECK_BLOCK_SCAN);
    return active(bot, options);
}

module.exports = { createBlockSearch, findBlocks };
