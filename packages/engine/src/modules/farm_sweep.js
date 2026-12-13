// 通用收种调度，思路取自 Baritone 的 FarmProcess：
//   1. 触及范围内能做的事立刻做（先收割、再补种），不为每株作物单独寻路、停下、再寻路；
//   2. 够不着时才移动，去「单位耗时能做最多事」的落脚点，一站把触及范围内的一片做完；
//   3. 挖掘在客户端是预测的（mineflayer 本地先改成空气），服务器拒绝时会把方块改回去——
//      所以一批挖完后统一等一小会儿复核，被改回的算失败，不会误记收获、也不会往原地补种。
// 本模块不认识任何具体服务器：任务、落脚点、移动、换手持、记账全部由调用方通过钩子提供。
const { Vec3 } = require('vec3');
const { createTaskRun, confirmationDelay, digBlock, cancelled } = require('../utils/taskRun');

const EYE_HEIGHT = 1.62;
const DEFAULT_REACH = 4.2; // 略小于原版 4.5，给反作弊和站位误差留余量
const keyOf = (p) => `${p.x},${p.y},${p.z}`;
const colKey = (x, z) => x * 131072 + z; // 数字键比字符串键快，农场坐标远小于 ±65536

// stand：落脚方块坐标（脚所在格）；pos：要操作的方块坐标。按站在格子中心估算眼睛位置。
function eyeDistance(stand, pos) {
    const dx = pos.x - stand.x, dy = pos.y + 0.5 - (stand.y + EYE_HEIGHT), dz = pos.z - stand.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

// 从真实眼睛位置算到方块中心的距离（执行动作前用，站位不一定在格子中心）。
function eyeDistanceFrom(eye, pos) {
    const dx = pos.x + 0.5 - eye.x, dy = pos.y + 0.5 - eye.y, dz = pos.z + 0.5 - eye.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

// 蛇形顺序：按 z 分成宽 band 的条带，偶数条带 x 递增、奇数条带 x 递减（剪草机式扫田）。
function sweepOrder(pos, band) {
    const row = Math.floor(pos.z / band);
    return [pos.y, row, row % 2 ? -pos.x : pos.x, pos.z];
}
function orderLess(a, b) {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
    return false;
}

/**
 * 选下一个落脚点。纯函数，便于测试。
 *  - 当前位置够得着任何任务：就地做（Baritone 的「够得着就先做」），不移动；
 *  - 否则 mode='sweep'（默认）：取蛇形顺序里最靠前的任务作锚点，在能够到它的落脚点里选顺带覆盖最多的——
 *    整片成熟时像剪草机一样逐条推进，不会东一块西一块地来回跑、留下零碎再回头；
 *  - mode='greedy'：按「可做的事 / (移动 + 做事耗时)」选全局最优，适合零星分散的目标。
 * @returns {{stand, tasks, score, travel} | null}
 */
function planNext({ from, tasks, stands, reach = DEFAULT_REACH, speed = 4.3, actionCost = 0.15, moveOverhead = 0.6, verticalWeight = 4, canReach, mode = 'sweep', band = 7 }) {
    if (!tasks.length || !stands.length) return null;
    const grid = new Map();
    let maxReach = reach;
    for (const t of tasks) {
        const k = colKey(t.pos.x, t.pos.z);
        const list = grid.get(k);
        if (list) list.push(t); else grid.set(k, [t]);
        if (t.reach > maxReach) maxReach = t.reach;
    }
    const r = Math.ceil(maxReach);
    const hitsOf = (s) => {
        const hits = [];
        for (let dx = -r; dx <= r; dx++) {
            for (let dz = -r; dz <= r; dz++) {
                const list = grid.get(colKey(s.x + dx, s.z + dz));
                if (!list) continue;
                for (const t of list) {
                    if (eyeDistance(s, t.pos) > (t.reach ?? reach)) continue;
                    if (canReach && !canReach(s, t)) continue;
                    hits.push(t);
                }
            }
        }
        return hits;
    };
    const travelTo = (s) => {
        if (s.x === from.x && s.y === from.y && s.z === from.z) return 0;
        return moveOverhead + Math.hypot(s.x - from.x, (s.y - from.y) * verticalWeight, s.z - from.z) / speed;
    };
    const here = stands.find((s) => s.x === from.x && s.y === from.y && s.z === from.z);
    if (here) {
        const hits = hitsOf(here);
        if (hits.length) return { stand: here, tasks: hits, score: Infinity, travel: 0 };
    }
    let anchor = null;
    if (mode === 'sweep') {
        let bestKey = null;
        for (const t of tasks) {
            const k = sweepOrder(t.pos, band);
            if (!bestKey || orderLess(k, bestKey)) { bestKey = k; anchor = t; }
        }
    }
    let best = null;
    for (const s of stands) {
        if (anchor && (eyeDistance(s, anchor.pos) > (anchor.reach ?? reach) || (canReach && !canReach(s, anchor)))) continue;
        const hits = hitsOf(s);
        if (!hits.length) continue;
        const travel = travelTo(s);
        const score = anchor ? hits.length - travel * 0.5 : hits.length / (travel + hits.length * actionCost);
        if (!best || score > best.score || (score === best.score && travel < best.travel)) best = { stand: s, tasks: hits, score, travel };
    }
    // 锚点从哪儿都够不着时退回全局贪心，剩下的交给调用方按不可达处理
    if (!best && anchor) return planNext({ from, tasks: tasks.filter((t) => t !== anchor), stands, reach, speed, actionCost, moveOverhead, verticalWeight, canReach, mode: 'greedy' });
    return best;
}

// 候选落脚格：只在任务附近找，避免每轮把整片农田都判一遍。数字键去重，几千个任务也只需几毫秒。
function standsNear(tasks, reach, isStand) {
    const seen = new Set(), out = [];
    for (const t of tasks) {
        const tr = t.reach ?? reach, r = Math.ceil(tr);
        for (let dx = -r; dx <= r; dx++) {
            for (let dz = -r; dz <= r; dz++) {
                if (dx * dx + dz * dz > tr * tr) continue;
                for (let dy = -1; dy <= 1; dy++) {
                    const x = t.pos.x + dx, y = t.pos.y + dy, z = t.pos.z + dz;
                    const k = (colKey(x, z) * 512) + (y & 511);
                    if (seen.has(k)) continue;
                    seen.add(k);
                    const p = { x, y, z };
                    if (isStand(p)) out.push(p);
                }
            }
        }
    }
    return out;
}

// 默认落脚判定：脚下实心且不是水/岩浆，脚和头所在格可穿过。
function defaultIsStand(bot) {
    return (p) => {
        const floor = bot.blockAt(new Vec3(p.x, p.y - 1, p.z));
        const feet = bot.blockAt(new Vec3(p.x, p.y, p.z));
        const head = bot.blockAt(new Vec3(p.x, p.y + 1, p.z));
        if (!floor || !feet || !head) return false;
        if (floor.boundingBox !== 'block' || /water|lava|cactus|magma/.test(floor.name)) return false;
        return feet.boundingBox === 'empty' && head.boundingBox === 'empty' && !/water|lava|fire|cactus/.test(feet.name + head.name);
    };
}

// 视线：沿射线每 0.2 格采样，途中遇到实心方块（目标格本身除外）即视为被挡。
function clearLine(bot, eye, pos) {
    const target = new Vec3(pos.x + 0.5, pos.y + 0.5, pos.z + 0.5);
    const delta = target.minus(eye);
    const steps = Math.ceil(delta.norm() / 0.2);
    const start = eye.floored();
    for (let i = 1; i < steps; i++) {
        const cell = eye.plus(delta.scaled(i / steps)).floored();
        if (cell.x === pos.x && cell.y === pos.y && cell.z === pos.z) return true;
        if (cell.equals(start)) continue;
        const block = bot.blockAt(cell);
        if (block && block.boundingBox === 'block') return false;
    }
    return true;
}

/**
 * @param {import('mineflayer').Bot | (() => import('mineflayer').Bot)} botOrGetter
 * @param {object} hooks
 *   check()                       每个动作前调用，抛错即中止（掉线、窗口、权限等）
 *   moveTo(stand)                 走到落脚格，失败抛错
 *   equip(task)                   切到该任务需要的手持（调用方自己缓存，已手持时直接返回）
 *   valid(task, block, below)     动作前复核实时方块，false 跳过
 *   prepare(task, block, below)   补种前的准备（如锄地），可选
 *   needsPrepare(task, block, below)  是否需要 prepare（不需要时不打断并行补种），可选
 *   onHarvest(task, block)        收割经服务器确认后调用；可返回同格的补种任务
 *   onPlant(task, block)          补种经服务器确认后调用
 *   onFail(task, reason, error)   单个任务失败（reverted/place-failed/stuck/...）
 *   onUnreachable(tasks, error)   这些任务从任何落脚点都去不了
 *   between()                     每站之间调用（进食、补种子等），可选
 *   isStand(p)                    落脚判定，可选
 *   canReach(stand, task)         规划用的廉价可达判定，可选（默认：目标与脚同层或上下一格）
 *   lineOfSight(eye, task)        动作前的视线判定，可选（默认沿射线查实心方块）
 *   isFatal(err)                  移动失败时判断是否应整体中止（而不是换个落脚点），可选
 */
function createFarmSweeper(botOrGetter, hooks = {}, options = {}) {
    const getBot = typeof botOrGetter === 'function' ? botOrGetter : () => botOrGetter;
    const o = {
        reach: DEFAULT_REACH,
        digGapMs: 50, // 两次挖掘之间的间隔：每 tick 一株，和人按住左键扫过一排的上限一样
        placeGapMs: 50,
        placeConcurrency: 3, // 同时在路上的补种包数
        placeTimeoutMs: 1500,
        routeMinBatch: 3, // 路线上一个停靠点至少有这么多活才专门停下
        restockWaitMs: 150, // 一组种子用完、等服务器同步背包的时间
        confirmMs: 400, // 一批挖完后等服务器回滚的时间
        maxAttempts: 3,
        maxMoveFailures: 3,
        mode: 'sweep',
        band: 7,
        ...options,
    };
    o.placeConcurrency = Math.max(1, Math.floor(Number(o.placeConcurrency)) || 1);
    let run;
    let activeBot;
    const completed = new Set();
    const taskKey = task => `${task.kind}:${keyOf(task.pos)}`;
    const check = () => {
        run.check();
        if (getBot() !== activeBot || !activeBot?.entity?.position) throw cancelled();
        hooks.check?.();
    };
    const exclusive = async (operation, ...args) => {
        if (run) throw Error('扫田任务正在运行');
        activeBot = getBot();
        run = createTaskRun(o.botInstance, activeBot);
        const cancel = () => { if (!o.botInstance || !run.current()) run.cancel(); };
        activeBot?.on?.('spawn', cancel);
        completed.clear();
        attempts.clear();
        badStands.clear();
        try {
            check();
            return await operation(...args);
        } finally {
            activeBot?.removeListener?.('spawn', cancel);
            run.cancel();
            run = activeBot = null;
        }
    };
    const pendingTasks = tasks => {
        const seen = new Set();
        return tasks.filter(task => {
            const key = taskKey(task);
            if (seen.has(key) || completed.has(key)) return false;
            seen.add(key);
            return true;
        });
    };
    const sleep = ms => run.sleep(ms);
    const stats = { stops: 0, moves: 0, harvested: 0, planted: 0, reverted: 0, failed: 0, unreachable: 0, startedAt: Date.now() };
    const attempts = new Map(); // 任务被选中却没完成的次数，防止死循环
    const badStands = new Map(); // 落脚格 -> 失败次数

    const vec = (p) => new Vec3(p.x, p.y, p.z);
    const eyeOf = (bot) => bot.entity.position.offset(0, bot.entity.eyeHeight ?? EYE_HEIGHT, 0);
    const feetOf = (bot) => {
        const p = bot.entity.position;
        return { x: Math.floor(p.x), y: Math.floor(p.y + 0.1), z: Math.floor(p.z) };
    };
    const reachOf = (t) => t.reach ?? o.reach;
    const groupOf = (t) => t.seed ?? t.cropType ?? t.crop ?? '';
    const isStand = (p) => (hooks.isStand || defaultIsStand(getBot()))(p);
    // 规划阶段每轮要判几十万对「落脚点×任务」，只做廉价判定；视线留到真正动手前再查。
    const canReach = hooks.canReach || ((stand, t) => Math.abs(t.pos.y - stand.y) <= 1);
    const lineOfSight = hooks.lineOfSight || ((eye, t) => clearLine(getBot(), eye, t.pos));

    function reachableNow(bot, t) {
        const eye = eyeOf(bot);
        return eyeDistanceFrom(eye, t.pos) <= reachOf(t) + 0.15 && canReach(feetOf(bot), t) && lineOfSight(eye, t);
    }

    function readTarget(bot, task) {
        check();
        const pos = vec(task.pos);
        const block = bot.blockAt(pos);
        const below = bot.blockAt(pos.offset(0, -1, 0));
        if (!block || (task.kind === 'plant' && !below) || !reachableNow(bot, task)) return null;
        if (hooks.valid && !hooks.valid(task, block, below)) return null;
        if (!hooks.valid && (task.kind === 'plant') !== (block.type === 0 || block.name === 'air')) return null;
        return { block, below };
    }

    async function harvestBatch(bot, list, followUps) {
        const dug = [];
        for (const t of list) {
            const before = readTarget(bot, t);
            if (!before) continue;
            const name = before.block.name;
            try {
                if (hooks.equip) await run.wait(() => hooks.equip(t), 8000, '切换工具');
            } catch (err) {
                check();
                if (hooks.isFatal?.(err)) throw err;
                stats.failed++;
                hooks.onFail?.(t, 'equip-failed', err);
                continue;
            }
            const current = readTarget(bot, t);
            if (!current || current.block.name !== name) continue;
            try {
                await digBlock(run, bot, current.block, true);
            } catch (err) {
                check();
                if (hooks.isFatal?.(err)) throw err;
                if (err.code === 'TASK_TIMEOUT') completed.add(taskKey(t));
                stats.failed++;
                hooks.onFail?.(t, 'dig-failed', err);
                continue;
            }
            check();
            dug.push({ t, name });
            if (o.digGapMs) await sleep(o.digGapMs);
        }
        if (!dug.length) return 0;
        // 服务器拒绝挖掘时会补发方块更新把作物改回去；等一下再统一复核。
        await sleep(options.confirmMs ?? confirmationDelay(bot, o.confirmMs));
        let done = 0;
        for (const d of dug) {
            check();
            const now = bot.blockAt(vec(d.t.pos));
            if (!now || now.name === d.name) {
                stats.reverted++;
                hooks.onFail?.(d.t, 'reverted');
                continue;
            }
            done++;
            completed.add(taskKey(d.t));
            stats.harvested++;
            attempts.delete(keyOf(d.t.pos));
            const next = hooks.onHarvest?.(d.t, now);
            if (next) followUps.push(next);
        }
        return done;
    }

    // 补种：同一种子的包可以同时在路上（placeConcurrency 个），换种子、锄地前先等在途的都落地。
    // 不走 mineflayer 默认的「先等一个 tick 转头」，直接带朝向发包。
    const UP = new Vec3(0, 1, 0);
    // mineflayer 种不上时要等满 5 秒才报错；服务器正常回应只要几十毫秒，等 placeTimeoutMs 没回应就算失败
    const placeOnce = (bot, below) =>
        run.wait(() => typeof bot._placeBlockWithOptions === 'function'
            ? bot._placeBlockWithOptions(below, UP, { swingArm: 'right', forceLook: true })
            : bot.placeBlock(below, UP), options.placeTimeoutMs ?? confirmationDelay(bot, o.placeTimeoutMs), '补种');
    async function plantBatch(bot, list) {
        let done = 0, group, failure;
        const inflight = new Set();
        const settle = async () => {
            await Promise.all(inflight);
            if (failure) throw failure;
            check();
        };
        const placeOne = async (t, below) => {
            try {
                await placeOnce(bot, below);
            } catch (err) {
                check();
                if (hooks.isFatal?.(err)) throw err;
                if (err.code === 'TASK_TIMEOUT') completed.add(taskKey(t));
                stats.failed++;
                hooks.onFail?.(t, 'place-failed', err);
                return;
            }
            check();
            const now = bot.blockAt(vec(t.pos));
            if (!now || now.type === 0 || now.name === 'air' || hooks.onPlant?.(t, now) === false) {
                stats.failed++;
                return;
            }
            completed.add(taskKey(t));
            done++;
            stats.planted++;
            attempts.delete(keyOf(t.pos));
        };
        try {
            for (const t of list) {
                if (failure) throw failure;
                check();
                let block = bot.blockAt(vec(t.pos));
                let below = bot.blockAt(vec(t.pos).offset(0, -1, 0));
                if (!block || !below || (hooks.valid && !hooks.valid(t, block, below))) continue;
                if (!reachableNow(bot, t)) continue;
                if (hooks.prepare && (!hooks.needsPrepare || hooks.needsPrepare(t, block, below))) {
                    await settle();
                    const target = readTarget(bot, t);
                    if (!target) continue;
                    await run.wait(() => hooks.prepare(t, target.block, target.below), 10000, '补种准备');
                    group = undefined; // 锄地换过手持
                    check();
                    block = bot.blockAt(vec(t.pos));
                    below = bot.blockAt(vec(t.pos).offset(0, -1, 0));
                    if (!block || !below || (hooks.valid && !hooks.valid(t, block, below))) continue;
                }
                const g = groupOf(t);
                if (g !== group) { await settle(); group = g; }
                // 换手持失败（例如这种种子刚好用完）只跳过这一株，不让整轮中断
                const equip = async () => {
                    try {
                        if (hooks.equip) await run.wait(() => hooks.equip(t), 8000, '切换种子');
                        return true;
                    } catch (err) {
                        check();
                        if (hooks.isFatal?.(err)) throw err;
                        stats.failed++;
                        hooks.onFail?.(t, 'equip-failed', err);
                        return false;
                    }
                };
                if (!(await equip())) continue;
                check();
                // 并行时服务器扣种子比客户端显示的快：手里剩的不比在途的包多，就先等落地、换上新一组再发，
                // 否则这一组的最后一两颗会在服务器那边已经空手的情况下发出去（实测每 64 颗丢 1–2 株）
                const held = bot.heldItem;
                if (inflight.size && (!held || (typeof held.count === 'number' && held.count <= inflight.size))) {
                    await settle();
                    if (o.restockWaitMs) await sleep(o.restockWaitMs);
                    check();
                    // 在途的落地后种子可能已经用完：重新复核再换手持
                    block = bot.blockAt(vec(t.pos));
                    below = bot.blockAt(vec(t.pos).offset(0, -1, 0));
                    if (!block || !below || (hooks.valid && !hooks.valid(t, block, below))) continue;
                    if (!(await equip())) continue;
                    check();
                }
                while (inflight.size >= o.placeConcurrency) await Promise.race(inflight);
                if (failure) throw failure;
                const current = readTarget(bot, t);
                if (!current || current.block.name !== block.name) continue;
                const placement = placeOne(t, current.below)
                    .catch(error => { failure ??= error; })
                    .finally(() => inflight.delete(placement));
                inflight.add(placement);
                if (o.placeGapMs) await sleep(o.placeGapMs);
            }
        } finally {
            await settle();
        }
        return done;
    }

    // 在当前位置把够得着的任务做完：先收割，再补种（含收割后立即补的同格）。
    async function actHere(tasks) {
        check();
        tasks = pendingTasks(tasks);
        const bot = getBot();
        const eye = eyeOf(bot);
        const byDistance = (a, b) => eyeDistanceFrom(eye, a.pos) - eyeDistanceFrom(eye, b.pos);
        const harvest = tasks.filter((t) => t.kind === 'harvest').sort(byDistance);
        const plant = tasks.filter((t) => t.kind === 'plant');
        const followUps = [];
        const harvested = await harvestBatch(bot, harvest, followUps);
        check();
        const seen = new Set(plant.map((t) => keyOf(t.pos)));
        for (const t of followUps) if (!seen.has(keyOf(t.pos))) { seen.add(keyOf(t.pos)); plant.push(t); }
        // 同一种子的排在一起：一站最多换几次手持（小麦/甜菜隔行种时按距离排会每株都换）
        plant.sort((a, b) => (groupOf(a) < groupOf(b) ? -1 : groupOf(a) > groupOf(b) ? 1 : byDistance(a, b)));
        const planted = await plantBatch(bot, pendingTasks(plant));
        return { harvested, planted };
    }

    /**
     * 反复「规划 → 移动 → 一站做完」直到没有任务。
     * @param {() => Array<{kind:'harvest'|'plant', pos, reach?}>} getTasks 每轮实时生成（应已过滤掉延后的格子）
     * @param {{ deadline?: number, maxStops?: number }} [limits]
     */
    async function sweep(getTasks, limits = {}) {
        const maxStops = limits.maxStops ?? Infinity;
        for (let stop = 0; stop < maxStops; stop++) {
            check();
            if (limits.deadline && Date.now() > limits.deadline) return { ...stats, reason: 'deadline' };
            if (hooks.between) await run.wait(() => hooks.between(), 30000, '站间等待');
            check();
            const tasks = pendingTasks(getTasks()).filter((t) => (attempts.get(keyOf(t.pos)) || 0) < o.maxAttempts);
            if (!tasks.length) return { ...stats, reason: 'done' };
            const bot = getBot();
            const from = feetOf(bot);
            const memo = new Map();
            const standOnce = (p) => { const k = keyOf(p); if (!memo.has(k)) memo.set(k, isStand(p)); return memo.get(k); };
            const stands = standsNear(tasks, o.reach, standOnce).filter((s) => (badStands.get(keyOf(s)) || 0) < o.maxMoveFailures);
            if (!stands.some((s) => s.x === from.x && s.y === from.y && s.z === from.z)) stands.push(from);
            const plan = planNext({ from, tasks, stands, reach: o.reach, canReach, mode: o.mode, band: o.band });
            if (!plan) {
                stats.unreachable += tasks.length;
                hooks.onUnreachable?.(tasks, Error('没有能同时站立并够到这些作物的位置'));
                return { ...stats, reason: 'unreachable' };
            }
            for (const t of plan.tasks) attempts.set(keyOf(t.pos), (attempts.get(keyOf(t.pos)) || 0) + 1);
            if (plan.travel > 0) {
                try {
                    await run.wait(() => hooks.moveTo(plan.stand), 30000, '移动');
                    check();
                    stats.moves++;
                } catch (err) {
                    check();
                    if (hooks.isFatal?.(err)) throw err;
                    const k = keyOf(plan.stand);
                    badStands.set(k, (badStands.get(k) || 0) + 1);
                    // 所有候选落脚点都失败过的任务才算真不可达，交给调用方延后
                    const stuck = plan.tasks.filter((t) => (attempts.get(keyOf(t.pos)) || 0) >= o.maxAttempts);
                    if (stuck.length) {
                        stats.unreachable += stuck.length;
                        hooks.onUnreachable?.(stuck, err);
                    }
                    continue;
                }
            }
            stats.stops++;
            await actHere(plan.tasks);
            check();
            for (const t of plan.tasks) {
                if ((attempts.get(keyOf(t.pos)) || 0) >= o.maxAttempts) hooks.onFail?.(t, 'stuck');
            }
        }
        return { ...stats, reason: 'max-stops' };
    }

    /**
     * 剪草机式整层巡田：沿固定的蛇形路线只往前走，每个停靠点把够得着的活全做完，没活的点直接路过。
     * 身后新成熟的不回头追（留给下一圈），避免随机成熟时东一株西一株来回跑。
     * @param {Array<{x,y,z}>} route buildRoute 生成的停靠点
     * @param {() => Array} getTasks 每个停靠点实时生成
     */
    async function sweepRoute(route, getTasks) {
        if (!route.length) return { ...stats, reason: 'empty-route' };
        const bot = getBot();
        const from = feetOf(bot);
        const d = (s) => Math.hypot(s.x - from.x, (s.y - from.y) * 4, s.z - from.z);
        const ordered = d(route[route.length - 1]) < d(route[0]) ? [...route].reverse() : route; // 从离自己近的一头开始
        for (const stand of ordered) {
            check();
            if (hooks.between) await run.wait(() => hooks.between(), 30000, '站间等待');
            check();
            if ((badStands.get(keyOf(stand)) || 0) >= o.maxMoveFailures) continue;
            const hits = pendingTasks(getTasks()).filter((t) => (attempts.get(keyOf(t.pos)) || 0) < o.maxAttempts
                && eyeDistance(stand, t.pos) <= reachOf(t) && canReach(stand, t));
            if (!hits.length) continue;
            const here = feetOf(getBot());
            const away = here.x !== stand.x || here.y !== stand.y || here.z !== stand.z;
            // 为一两株专门停一次（约 1.3 秒）不划算：路过，下一圈和周围新熟的一起收
            if (away && hits.length < o.routeMinBatch) continue;
            if (away) {
                try {
                    await run.wait(() => hooks.moveTo(stand), 30000, '移动');
                    check();
                    stats.moves++;
                } catch (err) {
                    check();
                    if (hooks.isFatal?.(err)) throw err;
                    badStands.set(keyOf(stand), (badStands.get(keyOf(stand)) || 0) + 1);
                    // 这个点去不了：它负责的格子交给调用方延后，下一圈不再反复撞同一处
                    stats.unreachable += hits.length;
                    hooks.onUnreachable?.(hits, err);
                    continue;
                }
            }
            for (const t of hits) attempts.set(keyOf(t.pos), (attempts.get(keyOf(t.pos)) || 0) + 1);
            stats.stops++;
            await actHere(hits);
        }
        return { ...stats, reason: 'route-done' };
    }

    return {
        sweep: (getTasks, limits = {}) => exclusive(sweep, getTasks, limits),
        sweepRoute: (route, getTasks) => exclusive(sweepRoute, route, getTasks),
        actHere: tasks => exclusive(actHere, tasks),
        stats, planNext, isStand,
    };
}

/**
 * 为一块矩形农田生成蛇形停靠点：z 方向每 laneSpacing 格一条线，线上每 stepSpacing 格一个点，
 * 默认 6×5 的网格保证每一格都在某个点的触及范围内（触及 4.2 时水平半径约 4 格）。
 * 理想点站不住（水坑、楼梯、瓜）就在附近 radius 格内找最近的可站格。
 * @param {{minX,maxX,minZ,maxZ,y}} area 作物所在格的范围；y 为落脚格（脚）的高度
 */
function buildRoute(area, { laneSpacing = 6, stepSpacing = 5, isStand, radius = 2 } = {}) {
    const axis = (min, max, step) => {
        const half = Math.floor(step / 2), out = [];
        for (let v = min + half; v <= max; v += step) out.push(v);
        if (!out.length || max - out[out.length - 1] > half) out.push(Math.max(min, max - half));
        return out;
    };
    const lanes = axis(area.minZ, area.maxZ, laneSpacing), steps = axis(area.minX, area.maxX, stepSpacing);
    const route = [], used = new Set();
    lanes.forEach((z, i) => {
        for (const x of i % 2 ? [...steps].reverse() : steps) {
            let best = null;
            for (let r = 0; r <= radius && !best; r++) {
                for (let dx = -r; dx <= r && !best; dx++) {
                    for (let dz = -r; dz <= r; dz++) {
                        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
                        const p = { x: x + dx, y: area.y, z: z + dz };
                        if (!isStand || isStand(p)) { best = p; break; }
                    }
                }
            }
            if (best && !used.has(keyOf(best))) { used.add(keyOf(best)); route.push(best); }
        }
    });
    return route;
}

module.exports = { createFarmSweeper, buildRoute, planNext, standsNear, eyeDistance, clearLine, defaultIsStand, keyOf, DEFAULT_REACH };
