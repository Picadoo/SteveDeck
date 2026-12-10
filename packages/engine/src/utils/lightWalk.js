// Lightweight read-only 2.5D ground pathfinder (Baritone-style Weighted A* + time-sliced + LOS fast path).
// Only handles non-destructive ground movement (walking, slabs, stairs, 1-block jumps, <=3-block drops,
// hazard/fence avoidance). Mining (automine/dig) and allowDig=true remain on mineflayer-pathfinder.
const { Vec3 } = require('vec3');

const CONTROL_KEYS = ['forward', 'back', 'left', 'right', 'jump', 'sprint'];
const AIR_CELL = Object.freeze({ unloaded: false, hazard: false, passable: true, tallBlocker: false, supportTopY: 0 });
const UNLOADED_CELL = Object.freeze({ unloaded: true, hazard: false, passable: false, tallBlocker: false, supportTopY: 0 });
const HAZARD_RE = /(?:^|_)(?:lava|flowing_lava|water|flowing_water|fire|soul_fire|cactus|magma|magma_block|sweet_berry_bush|powder_snow|wither_rose|campfire|soul_campfire|cobweb|web)$/;
const TALL_BLOCKER_RE = /(?:_fence|_wall|fence_gate|nether_brick_fence)$/;
const DOOR_RE = /_door$/;

const DIRS = [
    [1, 0, false],
    [-1, 0, false],
    [0, 1, false],
    [0, -1, false],
    [1, 1, true],
    [1, -1, true],
    [-1, 1, true],
    [-1, -1, true],
];

class MinHeap {
    constructor() {
        this.items = [];
    }

    get size() {
        return this.items.length;
    }

    push(node) {
        const arr = this.items;
        arr.push(node);
        let idx = arr.length - 1;
        while (idx > 0) {
            const p = (idx - 1) >> 1;
            if (compareNodes(arr[idx], arr[p]) >= 0) break;
            const tmp = arr[p];
            arr[p] = arr[idx];
            arr[idx] = tmp;
            idx = p;
        }
    }

    pop() {
        const arr = this.items;
        if (arr.length === 0) return null;
        const top = arr[0];
        const last = arr.pop();
        if (arr.length > 0 && last) {
            arr[0] = last;
            let idx = 0;
            const n = arr.length;
            while (true) {
                let best = idx;
                const l = (idx << 1) + 1;
                const r = l + 1;
                if (l < n && compareNodes(arr[l], arr[best]) < 0) best = l;
                if (r < n && compareNodes(arr[r], arr[best]) < 0) best = r;
                if (best === idx) break;
                const tmp = arr[idx];
                arr[idx] = arr[best];
                arr[best] = tmp;
                idx = best;
            }
        }
        return top;
    }
}

function compareNodes(a, b) {
    if (a.f !== b.f) return a.f - b.f;
    return a.h - b.h;
}

/** Normalize mineflayer-pathfinder goal objects or plain descriptors into a typed goal, or null if unsupported. */
function parseGoal(goal) {
    if (!goal || typeof goal !== 'object') return null;
    if (goal.goal || Array.isArray(goal.goals)) return null;
    if (typeof goal.type === 'string' && !['follow', 'near', 'block', 'xz'].includes(goal.type)) {
        return null;
    }

    if (goal.entity && typeof goal.entity === 'object' && (typeof goal.rangeSq === 'number' || goal.type === 'follow')) {
        const rawRange = typeof goal.range === 'number' && Number.isFinite(goal.range)
            ? goal.range
            : Math.sqrt(typeof goal.rangeSq === 'number' && Number.isFinite(goal.rangeSq) ? (goal.rangeSq || 4) : 4);
        return {
            type: 'follow',
            entity: goal.entity,
            range: Math.max(0.8, rawRange),
        };
    }

    if (
        !goal.entity &&
        typeof goal.x === 'number' &&
        typeof goal.y === 'number' &&
        typeof goal.z === 'number' &&
        Number.isFinite(goal.x) &&
        Number.isFinite(goal.y) &&
        Number.isFinite(goal.z) &&
        (typeof goal.rangeSq === 'number' || goal.type === 'near')
    ) {
        const rawRange = typeof goal.range === 'number' && Number.isFinite(goal.range)
            ? goal.range
            : Math.sqrt(typeof goal.rangeSq === 'number' && Number.isFinite(goal.rangeSq) && goal.rangeSq >= 0 ? goal.rangeSq : 4);
        return {
            type: 'near',
            x: Math.floor(goal.x),
            y: Math.floor(goal.y),
            z: Math.floor(goal.z),
            range: Math.max(0.5, rawRange),
        };
    }

    if (
        !goal.entity &&
        goal.rangeSq == null &&
        typeof goal.x === 'number' &&
        typeof goal.y === 'number' &&
        typeof goal.z === 'number' &&
        Number.isFinite(goal.x) &&
        Number.isFinite(goal.y) &&
        Number.isFinite(goal.z) &&
        (!goal.type || goal.type === 'block')
    ) {
        return {
            type: 'block',
            x: Math.floor(goal.x),
            y: Math.floor(goal.y),
            z: Math.floor(goal.z),
            range: 0.85,
        };
    }

    if (
        !goal.entity &&
        goal.y == null &&
        typeof goal.x === 'number' &&
        typeof goal.z === 'number' &&
        Number.isFinite(goal.x) &&
        Number.isFinite(goal.z) &&
        (!goal.type || goal.type === 'xz')
    ) {
        return {
            type: 'xz',
            x: Math.floor(goal.x),
            z: Math.floor(goal.z),
            range: 0.9,
        };
    }

    return null;
}

/** Check whether a world position satisfies the normalized ground goal. */
function isGoalReached(pos, parsedGoal) {
    if (!pos || !parsedGoal) return false;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return false;

    if (parsedGoal.type === 'block') {
        const horiz = Math.hypot(pos.x - (parsedGoal.x + 0.5), pos.z - (parsedGoal.z + 0.5));
        return horiz <= 0.75 && Math.abs(pos.y - parsedGoal.y) <= 1.15;
    }
    if (parsedGoal.type === 'near') {
        const d = Math.hypot(pos.x - (parsedGoal.x + 0.5), pos.y - parsedGoal.y, pos.z - (parsedGoal.z + 0.5));
        return d <= parsedGoal.range;
    }
    if (parsedGoal.type === 'xz') {
        const horiz = Math.hypot(pos.x - (parsedGoal.x + 0.5), pos.z - (parsedGoal.z + 0.5));
        return horiz <= parsedGoal.range;
    }
    if (parsedGoal.type === 'follow') {
        const ep = parsedGoal.entity?.position;
        if (!ep || !Number.isFinite(ep.x) || !Number.isFinite(ep.y) || !Number.isFinite(ep.z)) return false;
        return Math.hypot(pos.x - ep.x, pos.y - ep.y, pos.z - ep.z) <= parsedGoal.range;
    }
    return false;
}

/** Classify a block into compact passability, hazard, and top-surface support flags. */
function classifyBlock(block) {
    if (!block) return UNLOADED_CELL;
    const name = typeof block.name === 'string' ? block.name : '';
    if (name === 'air' || name === 'cave_air' || name === 'void_air') return AIR_CELL;

    const hazard = Boolean(block.isLiquid === true || HAZARD_RE.test(name));
    const props = typeof block.getProperties === 'function' ? block.getProperties() : block._properties;
    const isOpen = props?.open === true;

    if (TALL_BLOCKER_RE.test(name)) {
        if (!isOpen) return { unloaded: false, hazard, passable: false, tallBlocker: true, supportTopY: 0 };
        return { unloaded: false, hazard, passable: !hazard, tallBlocker: false, supportTopY: 0 };
    }

    if (DOOR_RE.test(name)) {
        if (!isOpen) return { unloaded: false, hazard, passable: false, tallBlocker: false, supportTopY: 0 };
        return { unloaded: false, hazard, passable: !hazard, tallBlocker: false, supportTopY: 0 };
    }

    if (name === 'lily_pad' || name === 'waterlily') {
        return { unloaded: false, hazard: false, passable: true, tallBlocker: false, supportTopY: 0.0625 };
    }

    let maxY = 0;
    if (Array.isArray(block.shapes) && block.shapes.length > 0) {
        for (const s of block.shapes) {
            if (Array.isArray(s) && s.length >= 5 && Number.isFinite(s[4]) && s[4] > maxY) {
                maxY = s[4];
            }
        }
    } else if (block.boundingBox === 'block') {
        maxY = 1;
    }

    if (block.boundingBox === 'empty' || maxY <= 0.25) {
        return { unloaded: false, hazard, passable: !hazard, tallBlocker: false, supportTopY: 0 };
    }
    if (maxY > 1.05) {
        return { unloaded: false, hazard, passable: false, tallBlocker: true, supportTopY: 0 };
    }
    if (maxY >= 0.35) {
        return { unloaded: false, hazard, passable: false, tallBlocker: false, supportTopY: hazard ? 0 : maxY };
    }
    return { unloaded: false, hazard, passable: false, tallBlocker: false, supportTopY: 0 };
}

/** Per-search block classification cache using 26-bit relative integer keys inside +/-255 XZ / +/-127 Y. */
function createWorldCache(bot, originX, originY, originZ) {
    const ox = Math.floor(originX);
    const oy = Math.floor(originY);
    const oz = Math.floor(originZ);
    const cellCache = new Map();
    const standCache = new Map();
    const probePos = new Vec3(0, 0, 0);
    let unloadedSeen = false;

    const keyOf = (x, y, z) => {
        const dx = x - ox;
        const dy = y - oy;
        const dz = z - oz;
        if (dx >= -256 && dx <= 255 && dz >= -256 && dz <= 255 && dy >= -128 && dy <= 127) {
            return ((dx + 256) << 17) | ((dz + 256) << 8) | (dy + 128);
        }
        return `${x},${y},${z}`;
    };

    const getCell = (x, y, z) => {
        const k = keyOf(x, y, z);
        const cached = cellCache.get(k);
        if (cached !== undefined) return cached;
        probePos.x = x;
        probePos.y = y;
        probePos.z = z;
        let cell;
        try {
            cell = classifyBlock(bot.blockAt(probePos));
        } catch (_e) {
            cell = UNLOADED_CELL;
        }
        if (cell.unloaded) unloadedSeen = true;
        cellCache.set(k, cell);
        return cell;
    };

    const getStandY = (x, y, z) => {
        const k = keyOf(x, y, z);
        const cached = standCache.get(k);
        if (cached !== undefined) return cached;

        const feet = getCell(x, y, z);
        if (feet.unloaded || feet.hazard || !feet.passable) {
            standCache.set(k, null);
            return null;
        }
        const head = getCell(x, y + 1, z);
        if (head.unloaded || head.hazard || !head.passable) {
            standCache.set(k, null);
            return null;
        }
        if (feet.supportTopY > 0) {
            const topY = y + feet.supportTopY;
            standCache.set(k, topY);
            return topY;
        }
        const support = getCell(x, y - 1, z);
        if (!support.unloaded && !support.hazard && !support.tallBlocker && support.supportTopY >= 0.35) {
            const topY = (y - 1) + support.supportTopY;
            standCache.set(k, topY);
            return topY;
        }
        standCache.set(k, null);
        return null;
    };

    return {
        keyOf,
        getCell,
        getStandY,
        hasUnloadedHit: () => unloadedSeen,
    };
}

function sampleStandAt(worldCache, lx, lz, refY) {
    const bx = Math.floor(lx);
    const bz = Math.floor(lz);
    const baseY = Math.round(refY);
    let bestY = null;
    let bestDiff = Infinity;
    for (const cy of [baseY, baseY + 1, baseY - 1]) {
        const sy = worldCache.getStandY(bx, cy, bz);
        if (sy == null) continue;
        const diff = Math.abs(sy - refY);
        if (diff <= 0.55 && diff < bestDiff) {
            bestDiff = diff;
            bestY = sy;
        }
    }
    return bestY;
}

/** Verify continuous walkable ground along a corridor of player width (+/-0.28) with <=0.55 step height. */
function hasLineOfSightGround(worldCache, fromPos, toPos, maxDist = 24) {
    const dx = toPos.x - fromPos.x;
    const dz = toPos.z - fromPos.z;
    const dist = Math.hypot(dx, dz);
    if (!Number.isFinite(dist) || dist > maxDist || Math.abs(toPos.y - fromPos.y) > 0.6) {
        return false;
    }
    if (dist < 0.05) {
        return sampleStandAt(worldCache, toPos.x, toPos.z, toPos.y) != null;
    }

    const perpX = -dz / dist;
    const perpZ = dx / dist;
    const steps = Math.max(1, Math.ceil(dist / 0.4));
    let curY = fromPos.y;

    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const cx = fromPos.x + dx * t;
        const cz = fromPos.z + dz * t;
        const centerY = sampleStandAt(worldCache, cx, cz, curY);
        if (centerY == null) return false;
        if (sampleStandAt(worldCache, cx - perpX * 0.28, cz - perpZ * 0.28, centerY) == null) return false;
        if (sampleStandAt(worldCache, cx + perpX * 0.28, cz + perpZ * 0.28, centerY) == null) return false;
        curY = centerY;
    }

    return Math.abs(curY - toPos.y) <= 0.6;
}

function resolveStartNode(worldCache, startPos) {
    const sx = Math.floor(startPos.x);
    const sz = Math.floor(startPos.z);
    const candidates = [
        Math.round(startPos.y),
        Math.floor(startPos.y),
        Math.ceil(startPos.y),
        Math.floor(startPos.y) - 1,
    ];
    let best = null;
    let bestDiff = Infinity;
    for (const sy of candidates) {
        const standY = worldCache.getStandY(sx, sy, sz);
        if (standY == null) continue;
        const diff = Math.abs(standY - startPos.y);
        if (diff <= 0.65 && diff < bestDiff) {
            bestDiff = diff;
            best = { x: sx, y: sy, z: sz, standY };
        }
    }
    return best;
}

function resolveTargetPoint(parsedGoal, fallbackY) {
    if (parsedGoal.type === 'follow') {
        const ep = parsedGoal.entity?.position;
        if (!ep) return null;
        return { x: Math.floor(ep.x), y: ep.y, z: Math.floor(ep.z) };
    }
    if (parsedGoal.type === 'xz') {
        return { x: parsedGoal.x, y: fallbackY, z: parsedGoal.z };
    }
    return { x: parsedGoal.x, y: parsedGoal.y, z: parsedGoal.z };
}

function heuristicCost(x, standY, z, target, goalType) {
    const adx = Math.abs(x - target.x);
    const adz = Math.abs(z - target.z);
    const h2d = Math.max(adx, adz) + (Math.SQRT2 - 1) * Math.min(adx, adz);
    if (goalType === 'xz') return h2d;
    const dy = target.y - standY;
    return h2d + (dy > 0 ? dy * 1.65 : -dy * 0.95);
}

function areDiagonalCornersClear(worldCache, x, z, dx, dz, checkY) {
    for (const [sx, sz] of [[x + dx, z], [x, z + dz]]) {
        const feet = worldCache.getCell(sx, checkY, sz);
        if (feet.unloaded || feet.hazard || !feet.passable) return false;
        const head = worldCache.getCell(sx, checkY + 1, sz);
        if (head.unloaded || head.hazard || !head.passable) return false;
        const floor = worldCache.getCell(sx, checkY - 1, sz);
        if (floor.hazard) return false;
    }
    return true;
}

function hasJumpHeadroom(worldCache, x, y, z) {
    const c = worldCache.getCell(x, y + 2, z);
    return !c.unloaded && !c.hazard && c.passable;
}

function pushTransition(neighbors, worldCache, node, dx, dz, isDiag, ny, candStandY, baseCost, maxDrop) {
    const nx = node.x + dx;
    const nz = node.z + dz;
    const deltaY = candStandY - node.standY;

    if (ny > node.y) {
        if (deltaY <= 0.6) {
            if (isDiag && !areDiagonalCornersClear(worldCache, node.x, node.z, dx, dz, ny)) return;
            neighbors.push({ x: nx, y: ny, z: nz, standY: candStandY, cost: baseCost + (deltaY > 0.05 ? 0.15 : 0) });
            return;
        }
        if (deltaY <= 1.05 && !isDiag && hasJumpHeadroom(worldCache, node.x, node.y, node.z)) {
            neighbors.push({ x: nx, y: ny, z: nz, standY: candStandY, cost: baseCost + 0.65 });
        }
        return;
    }

    if (ny === node.y) {
        if (Math.abs(deltaY) <= 0.6) {
            if (isDiag && !areDiagonalCornersClear(worldCache, node.x, node.z, dx, dz, node.y)) return;
            neighbors.push({ x: nx, y: ny, z: nz, standY: candStandY, cost: baseCost + (Math.abs(deltaY) > 0.05 ? 0.1 : 0) });
            return;
        }
        if (deltaY > 0.6 && deltaY <= 1.05 && !isDiag && hasJumpHeadroom(worldCache, node.x, node.y, node.z)) {
            neighbors.push({ x: nx, y: ny, z: nz, standY: candStandY, cost: baseCost + 0.65 });
            return;
        }
        if (deltaY < -0.6 && deltaY >= -1.0) {
            if (isDiag && !areDiagonalCornersClear(worldCache, node.x, node.z, dx, dz, node.y)) return;
            neighbors.push({ x: nx, y: ny, z: nz, standY: candStandY, cost: baseCost + 0.2 });
        }
        return;
    }

    const drop = node.y - ny;
    if (drop > 0 && drop <= maxDrop) {
        if (isDiag && (drop > 1 || !areDiagonalCornersClear(worldCache, node.x, node.z, dx, dz, node.y))) return;
        neighbors.push({ x: nx, y: ny, z: nz, standY: candStandY, cost: baseCost + 0.35 * drop });
    }
}

function collectNeighbors(worldCache, node, start, bounds) {
    const out = [];
    for (const [dx, dz, isDiag] of DIRS) {
        const nx = node.x + dx;
        const nz = node.z + dz;
        if (Math.abs(nx - start.x) > bounds.maxRadius || Math.abs(nz - start.z) > bounds.maxRadius) continue;

        const baseCost = isDiag ? Math.SQRT2 : 1;

        if (Math.abs(node.y + 1 - start.y) <= bounds.maxVertical) {
            const upStand = worldCache.getStandY(nx, node.y + 1, nz);
            if (upStand != null) {
                pushTransition(out, worldCache, node, dx, dz, isDiag, node.y + 1, upStand, baseCost, bounds.maxDrop);
            }
        }

        const flatStand = worldCache.getStandY(nx, node.y, nz);
        if (flatStand != null) {
            pushTransition(out, worldCache, node, dx, dz, isDiag, node.y, flatStand, baseCost, bounds.maxDrop);
            continue;
        }

        // Only evaluate falling into column (nx, nz) when both top clearance and current head level are open.
        const topHead = worldCache.getCell(nx, node.y + 1, nz);
        if (topHead.unloaded || topHead.hazard || !topHead.passable) continue;

        for (let d = 1; d <= bounds.maxDrop; d++) {
            const ny = node.y - d;
            if (Math.abs(ny - start.y) > bounds.maxVertical) break;
            const shaft = worldCache.getCell(nx, ny + 1, nz);
            if (shaft.unloaded || shaft.hazard || !shaft.passable) break;
            const dropStand = worldCache.getStandY(nx, ny, nz);
            if (dropStand != null) {
                pushTransition(out, worldCache, node, dx, dz, isDiag, ny, dropStand, baseCost, bounds.maxDrop);
                break;
            }
        }
    }
    return out;
}

function reconstructRawPath(endNode) {
    const list = [];
    let cur = endNode;
    while (cur) {
        list.push({ x: cur.x, y: cur.y, z: cur.z, standY: cur.standY });
        cur = cur.parent;
    }
    list.reverse();
    return list;
}

/** String-pull flatten-segment shortcutting over verified ground line-of-sight. */
function smoothWaypoints(worldCache, rawNodes, startPos) {
    if (rawNodes.length <= 2) {
        return rawNodes.length > 1 ? rawNodes.slice(1) : rawNodes;
    }
    const kept = [rawNodes[0]];
    let i = 0;
    while (i < rawNodes.length - 1) {
        let nextIdx = i + 1;
        const fromX = i === 0 && startPos ? startPos.x : rawNodes[i].x + 0.5;
        const fromZ = i === 0 && startPos ? startPos.z : rawNodes[i].z + 0.5;
        const maxLookahead = Math.min(rawNodes.length - 1, i + 16);
        for (let j = maxLookahead; j > i + 1; j--) {
            if (Math.abs(rawNodes[j].standY - rawNodes[i].standY) > 0.05) continue;
            if (
                hasLineOfSightGround(
                    worldCache,
                    { x: fromX, y: rawNodes[i].standY, z: fromZ },
                    { x: rawNodes[j].x + 0.5, y: rawNodes[j].standY, z: rawNodes[j].z + 0.5 },
                    20,
                )
            ) {
                nextIdx = j;
                break;
            }
        }
        kept.push(rawNodes[nextIdx]);
        i = nextIdx;
    }
    return kept.length > 1 ? kept.slice(1) : kept;
}

/**
 * Time-sliced Weighted A* with direct LOS fast path on read-only ground blocks.
 * @returns {Promise<{status: 'ok'|'partial'|'no_path', waypoints: Array, fastPath?: boolean, expanded: number, partial: boolean, unloadedHit?: boolean}>}
 */
async function findGroundPath(bot, startPos, parsedGoal, opts = {}) {
    if (!bot?.blockAt || !startPos || !parsedGoal) {
        return { status: 'no_path', waypoints: [], expanded: 0, partial: false };
    }
    const worldCache = createWorldCache(bot, startPos.x, startPos.y, startPos.z);
    const startNodeInfo = resolveStartNode(worldCache, startPos);
    if (!startNodeInfo) {
        return { status: 'no_path', waypoints: [], expanded: 0, partial: false, unloadedHit: worldCache.hasUnloadedHit() };
    }

    const target = resolveTargetPoint(parsedGoal, startNodeInfo.standY);
    if (!target) {
        return { status: 'no_path', waypoints: [], expanded: 0, partial: false };
    }

    // Fast path for open ground where a straight corridor of valid footing exists.
    if (parsedGoal.type !== 'xz') {
        const tyInt = Math.round(target.y);
        const targetStand = worldCache.getStandY(target.x, tyInt, target.z)
            ?? worldCache.getStandY(target.x, tyInt + 1, target.z);
        if (
            targetStand != null &&
            Math.abs(targetStand - startNodeInfo.standY) <= 0.6 &&
            hasLineOfSightGround(
                worldCache,
                { x: startPos.x, y: startNodeInfo.standY, z: startPos.z },
                { x: target.x + 0.5, y: targetStand, z: target.z + 0.5 },
                24,
            )
        ) {
            return {
                status: 'ok',
                waypoints: [{ x: target.x, y: Math.round(targetStand), z: target.z, standY: targetStand }],
                fastPath: true,
                expanded: 0,
                partial: false,
            };
        }
    }

    const weight = Number.isFinite(opts.weight) ? opts.weight : 1.4;
    const maxNodes = Number.isFinite(opts.maxNodes) ? opts.maxNodes : 2500;
    const sliceNodes = Number.isFinite(opts.sliceNodes) ? opts.sliceNodes : 350;
    const sliceMs = Number.isFinite(opts.sliceMs) ? opts.sliceMs : 4;
    const maxComputeMs = Number.isFinite(opts.maxComputeMs) ? opts.maxComputeMs : 80;
    const bounds = {
        maxDrop: Number.isFinite(opts.maxDrop) ? opts.maxDrop : 3,
        maxRadius: Number.isFinite(opts.maxRadius) ? opts.maxRadius : 96,
        maxVertical: Number.isFinite(opts.maxVertical) ? opts.maxVertical : 48,
    };
    const signal = opts.signal || null;

    const open = new MinHeap();
    const bestG = new Map();
    const closed = new Set();
    const startKey = worldCache.keyOf(startNodeInfo.x, startNodeInfo.y, startNodeInfo.z);
    const startH = heuristicCost(startNodeInfo.x, startNodeInfo.standY, startNodeInfo.z, target, parsedGoal.type);
    const rootNode = {
        x: startNodeInfo.x,
        y: startNodeInfo.y,
        z: startNodeInfo.z,
        standY: startNodeInfo.standY,
        k: startKey,
        g: 0,
        h: startH,
        f: weight * startH,
        parent: null,
    };
    open.push(rootNode);
    bestG.set(startKey, 0);

    let bestNode = rootNode;
    let expanded = 0;
    const t0 = Date.now();
    let sliceStart = t0;
    const nodePos = { x: 0, y: 0, z: 0 };

    while (open.size > 0 && expanded < maxNodes) {
        if (signal?.cancelled) break;
        if (expanded > 0 && expanded % sliceNodes === 0) {
            const now = Date.now();
            if (now - t0 >= maxComputeMs) break;
            if (now - sliceStart >= sliceMs) {
                await new Promise((resolve) => setImmediate(resolve));
                if (signal?.cancelled || Date.now() - t0 >= maxComputeMs) break;
                sliceStart = Date.now();
            }
        }

        const current = open.pop();
        if (!current) break;
        if (closed.has(current.k)) continue;
        if (current.g > (bestG.get(current.k) ?? Infinity)) continue;
        closed.add(current.k);
        expanded++;

        if (current.h < bestNode.h) {
            bestNode = current;
        }

        nodePos.x = current.x + 0.5;
        nodePos.y = current.standY;
        nodePos.z = current.z + 0.5;
        if (isGoalReached(nodePos, parsedGoal)) {
            const waypoints = smoothWaypoints(worldCache, reconstructRawPath(current), startPos);
            return {
                status: 'ok',
                waypoints,
                fastPath: false,
                expanded,
                partial: false,
            };
        }

        const neighbors = collectNeighbors(worldCache, current, startNodeInfo, bounds);
        for (const nb of neighbors) {
            const nk = worldCache.keyOf(nb.x, nb.y, nb.z);
            if (closed.has(nk)) continue;
            const tentativeG = current.g + nb.cost;
            if (tentativeG >= (bestG.get(nk) ?? Infinity)) continue;
            const h = heuristicCost(nb.x, nb.standY, nb.z, target, parsedGoal.type);
            bestG.set(nk, tentativeG);
            open.push({
                x: nb.x,
                y: nb.y,
                z: nb.z,
                standY: nb.standY,
                k: nk,
                g: tentativeG,
                h,
                f: tentativeG + weight * h,
                parent: current,
            });
        }
    }

    if (!signal?.cancelled && bestNode !== rootNode && startH - bestNode.h >= 2.5) {
        const waypoints = smoothWaypoints(worldCache, reconstructRawPath(bestNode), startPos);
        if (waypoints.length > 0) {
            return {
                status: 'partial',
                waypoints,
                fastPath: false,
                expanded,
                partial: true,
                unloadedHit: worldCache.hasUnloadedHit(),
            };
        }
    }

    return {
        status: 'no_path',
        waypoints: [],
        expanded,
        partial: false,
        unloadedHit: worldCache.hasUnloadedHit(),
    };
}

function releaseControls(bot) {
    if (!bot || typeof bot.setControlState !== 'function') return;
    for (const k of CONTROL_KEYS) {
        try {
            bot.setControlState(k, false);
        } catch (_e) { /* ignore */ }
    }
}

function normalizeYawDelta(targetYaw, currentYaw = 0) {
    const diff = Number(targetYaw) - (Number.isFinite(currentYaw) ? currentYaw : 0);
    if (!Number.isFinite(diff)) return 0;
    return Math.atan2(Math.sin(diff), Math.cos(diff));
}

function hasGoalArrived(pos, parsedGoal, finalWp) {
    if (!isGoalReached(pos, parsedGoal)) return false;
    if (parsedGoal.type !== 'block') return true;
    if (Math.abs(parsedGoal.y - pos.y) <= 0.65) return true;
    return Boolean(finalWp && Math.abs(finalWp.standY - pos.y) <= 0.65);
}

function followSegmentWaypoints(bot, parsedGoal, pathRes, segTarget, ctx) {
    const waypoints = pathRes.waypoints;
    const finalWp = waypoints[waypoints.length - 1];
    return new Promise((resolve) => {
        let wpIdx = 0;
        let settled = false;
        let lastCheckAt = Date.now();
        let lastX = bot.entity?.position?.x ?? 0;
        let lastZ = bot.entity?.position?.z ?? 0;
        let jumpPulseUntil = 0;

        const finish = (outcome) => {
            if (settled) return;
            settled = true;
            clearInterval(timer);
            if (ctx.clearTickAbort) ctx.clearTickAbort();
            resolve(outcome);
        };

        ctx.setTickAbort(() => finish(bot.entity?.position ? 'cancelled' : 'offline'));

        const tick = () => {
            if (settled) return;
            const pos = bot.entity?.position;
            if (!pos) {
                finish('offline');
                return;
            }
            if (ctx.isCancelled()) {
                finish('cancelled');
                return;
            }
            const now = Date.now();
            if (now >= ctx.deadline) {
                finish('timeout');
                return;
            }
            if (hasGoalArrived(pos, parsedGoal, finalWp)) {
                finish('reached');
                return;
            }
            if (parsedGoal.type === 'follow' && segTarget) {
                const ep = parsedGoal.entity?.position;
                if (!ep) {
                    finish('no_path');
                    return;
                }
                if (
                    Math.hypot(ep.x - segTarget.x, ep.z - segTarget.z) > 2.5 ||
                    Math.abs(ep.y - segTarget.y) > 1.5
                ) {
                    finish('replan');
                    return;
                }
            }

            while (wpIdx < waypoints.length) {
                const w = waypoints[wpIdx];
                const hDist = Math.hypot(w.x + 0.5 - pos.x, w.z + 0.5 - pos.z);
                const threshold = wpIdx < waypoints.length - 1 ? 0.65 : 0.45;
                if (hDist <= threshold && w.standY - pos.y <= 0.45 && pos.y - w.standY <= 1.15) {
                    wpIdx++;
                } else {
                    break;
                }
            }

            if (wpIdx >= waypoints.length) {
                finish(pathRes.partial || parsedGoal.type === 'follow' ? 'replan' : 'reached_end');
                return;
            }

            if (now - lastCheckAt >= 400) {
                const moved = Math.hypot(pos.x - lastX, pos.z - lastZ);
                lastCheckAt = now;
                lastX = pos.x;
                lastZ = pos.z;
                if (moved < 0.15) {
                    ctx.stuckState.stuckCount++;
                    if (ctx.stuckState.stuckCount === 1) {
                        jumpPulseUntil = now + 180;
                    } else if (ctx.stuckState.stuckCount === 2) {
                        finish('replan');
                        return;
                    } else {
                        finish('stuck');
                        return;
                    }
                } else if (moved >= 0.35) {
                    ctx.stuckState.stuckCount = 0;
                }
            }

            const wp = waypoints[wpIdx];
            const dx = wp.x + 0.5 - pos.x;
            const dz = wp.z + 0.5 - pos.z;
            const horizDist = Math.hypot(dx, dz);
            const yaw = Math.atan2(-dx, -dz);
            if (Math.abs(normalizeYawDelta(yaw, bot.entity.yaw)) > 0.04) {
                try {
                    Promise.resolve(bot.look(yaw, 0, true)).catch(() => {});
                } catch (_e) { /* ignore */ }
            }

            const pulsingJump = now < jumpPulseUntil;
            const needJump = pulsingJump || (wp.standY - pos.y > 0.55 && horizDist < 1.45);
            const canSprint = !pulsingJump && !needJump && horizDist > 2.8 && wp.standY - pos.y <= 0.25 && (bot.food ?? 20) > 6;

            try {
                bot.setControlState('forward', true);
                bot.setControlState('sprint', canSprint);
                bot.setControlState('jump', needJump);
            } catch (_e) { /* ignore */ }
        };

        const timer = setInterval(tick, 50);
        tick();
    });
}

/**
 * Walk cleanly along ground waypoints toward a Mineflayer or descriptor goal without accessing bot.pathfinder.
 * @returns {Promise<{ok: boolean, reason?: string, usedFallback?: boolean, unloadedHit?: boolean}>}
 */
async function walkToGoal(bot, rawGoal, opts = {}) {
    const parsed = parseGoal(rawGoal);
    if (!parsed) return { ok: false, reason: 'unsupported' };
    if (!bot?.entity?.position) return { ok: false, reason: 'offline' };
    if (isGoalReached(bot.entity.position, parsed)) return { ok: true, usedFallback: false };
    if (opts.signal?.cancelled) return { ok: false, reason: 'cancelled' };

    const botInstance = opts.botInstance || null;
    let cancelled = false;
    let abortTick = null;
    const isCancelled = () => cancelled || Boolean(opts.signal?.cancelled);
    const ownsActiveWalk = () => {
        if (!botInstance) return true;
        return opts.parentHandle
            ? botInstance._activeLightWalk === opts.parentHandle
            : botInstance._activeLightWalk === walkHandle;
    };
    const walkHandle = {
        cancel: () => {
            if (cancelled) return;
            cancelled = true;
            abortTick?.();
            if (ownsActiveWalk()) {
                releaseControls(bot);
            }
            if (botInstance) {
                if (!opts.parentHandle && botInstance._activeLightWalk === walkHandle) {
                    botInstance._activeLightWalk = null;
                    botInstance._lightWalkActive = false;
                } else if (opts.parentHandle && botInstance._activeLightWalk === opts.parentHandle) {
                    botInstance._lightWalkActive = false;
                }
            }
        },
    };
    opts.onCancelHook?.(walkHandle.cancel);

    if (botInstance) {
        if (botInstance._activeLightWalk && botInstance._activeLightWalk !== opts.parentHandle) {
            try { botInstance._activeLightWalk.cancel?.(); } catch (_e) { /* ignore */ }
        }
        if (!opts.parentHandle) {
            botInstance._activeLightWalk = walkHandle;
        }
        botInstance._lightWalkActive = true;
        try { botInstance.wakePhysics?.(); } catch (_e) { /* ignore */ }
        try { botInstance.restoreChunkRetention?.(); } catch (_e) { /* ignore */ }
    }

    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 20000;
    const deadline = Date.now() + timeoutMs;
    const maxSegments = Number.isFinite(opts.maxSegments) ? opts.maxSegments : 6;
    const stuckState = { stuckCount: 0 };

    try {
        for (let seg = 0; seg < maxSegments; seg++) {
            const pos = bot.entity?.position;
            if (!pos) return { ok: false, reason: 'offline' };
            if (isCancelled()) return { ok: false, reason: 'cancelled' };
            if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
            if (hasGoalArrived(pos, parsed, null)) return { ok: true, usedFallback: false };

            const segTarget = parsed.type === 'follow' && parsed.entity?.position
                ? { x: parsed.entity.position.x, y: parsed.entity.position.y, z: parsed.entity.position.z }
                : null;
            if (parsed.type === 'follow' && !segTarget) {
                return { ok: false, reason: 'no_path' };
            }

            const remainingMs = Math.max(10, deadline - Date.now());
            const pathRes = await findGroundPath(bot, pos, parsed, {
                ...opts,
                maxComputeMs: Math.min(Number.isFinite(opts.maxComputeMs) ? opts.maxComputeMs : 80, remainingMs),
                signal: { get cancelled() { return isCancelled(); } },
            });

            if (isCancelled()) return { ok: false, reason: 'cancelled' };
            if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
            if (pathRes.status === 'no_path' || !pathRes.waypoints.length) {
                return { ok: false, reason: 'no_path', unloadedHit: pathRes.unloadedHit };
            }

            const outcome = await followSegmentWaypoints(bot, parsed, pathRes, segTarget, {
                deadline,
                isCancelled,
                stuckState,
                setTickAbort: (fn) => { abortTick = fn; },
                clearTickAbort: () => { abortTick = null; },
            });
            // 若已经被取消（如手动操作抢占）或失去控制权，绝不在异步恢复后清空新手动按键
            if (!isCancelled() && ownsActiveWalk()) {
                releaseControls(bot);
            }

            if (outcome === 'reached') return { ok: true, usedFallback: false };
            if (outcome === 'cancelled') return { ok: false, reason: 'cancelled' };
            if (outcome === 'offline') return { ok: false, reason: 'offline' };
            if (outcome === 'timeout') return { ok: false, reason: 'timeout' };
            if (outcome === 'stuck') return { ok: false, reason: 'stuck' };
            if (outcome === 'no_path') return { ok: false, reason: 'no_path' };
            if (outcome === 'reached_end') {
                if (hasGoalArrived(bot.entity?.position, parsed, pathRes.waypoints[pathRes.waypoints.length - 1])) {
                    return { ok: true, usedFallback: false };
                }
            }
        }
        return bot.entity?.position && hasGoalArrived(bot.entity.position, parsed, null)
            ? { ok: true, usedFallback: false }
            : { ok: false, reason: 'stuck' };
    } finally {
        if (!isCancelled() && ownsActiveWalk()) {
            releaseControls(bot);
        }
        if (botInstance) {
            if (!opts.parentHandle && botInstance._activeLightWalk === walkHandle) {
                botInstance._activeLightWalk = null;
                botInstance._lightWalkActive = false;
            } else if (opts.parentHandle && botInstance._activeLightWalk === opts.parentHandle) {
                botInstance._lightWalkActive = false;
            }
        }
    }
}

/**
 * Continuous lightweight entity follower with automatic handoff callback when terrain requires pathfinder.
 */
function createLightFollower(bot, botInstance, entity, range, opts = {}) {
    if (botInstance?._activeLightWalk) {
        try { botInstance._activeLightWalk.cancel?.(); } catch (_e) { /* ignore */ }
    }

    let stopped = false;
    let walking = false;
    let timer = null;
    let abortWalk = null;
    const stopDist = Math.max(0.8, Number(range) || 2);

    const stop = () => {
        if (stopped) return;
        stopped = true;
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        abortWalk?.();
        abortWalk = null;
        releaseControls(bot);
        if (botInstance?._activeLightWalk === handle) {
            botInstance._activeLightWalk = null;
            botInstance._lightWalkActive = false;
        }
    };

    const handle = {
        isFollower: true,
        isActive: () => !stopped,
        cancel: stop,
        stop,
    };

    if (botInstance) {
        botInstance._activeLightWalk = handle;
        botInstance._lightWalkActive = false;
    }

    const poll = () => {
        if (stopped || walking) return;
        const pos = bot?.entity?.position;
        const ep = entity?.position;
        if (!pos || !ep) return;
        const dist = Math.hypot(pos.x - ep.x, pos.y - ep.y, pos.z - ep.z);
        if (dist <= stopDist + 0.6) {
            releaseControls(bot);
            return;
        }

        walking = true;
        walkToGoal(
            bot,
            { type: 'follow', entity, range: stopDist },
            {
                timeoutMs: Number.isFinite(opts.segmentTimeoutMs) ? opts.segmentTimeoutMs : 12000,
                botInstance,
                parentHandle: handle,
                onCancelHook: (fn) => {
                    abortWalk = fn;
                },
                signal: {
                    get cancelled() { return stopped; },
                },
            },
        )
            .then((res) => {
                walking = false;
                abortWalk = null;
                if (stopped) return;
                if (!res.ok && (res.reason === 'no_path' || res.reason === 'stuck' || res.reason === 'unsupported')) {
                    stop();
                    opts.onFallback?.(res.reason);
                }
            })
            .catch(() => {
                walking = false;
                abortWalk = null;
            });
    };

    timer = setInterval(poll, 300);
    poll();
    return handle;
}

module.exports = {
    parseGoal,
    isGoalReached,
    classifyBlock,
    createWorldCache,
    hasLineOfSightGround,
    findGroundPath,
    normalizeYawDelta,
    walkToGoal,
    createLightFollower,
};
