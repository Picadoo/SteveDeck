// 寻路助手：带超时；非破坏地面行走优先走轻量只读寻路（lightWalk），不可达或破坏模式无缝回退 pathfinder。
// 修复面：pathfinder.goto 对「不可达目标」可能永不 resolve/reject —— 裸 await 会永久挂起调用方
//（automine 卡死在 APPROACH/ADVANCE、openContainerAt 永久挂死等）。超时一律以 throw 形式暴露，
// 由调用方按各自语义处理（熔断/跳过/继续尝试开箱）。
const { parseGoal, walkToGoal } = require('./lightWalk');

function canUseLightWalk(bot, goal, opts) {
    if (opts?.forcePathfinder) return false;
    if (opts?.botInstance?.config?.settings?.allowDig) return false;
    if (opts?.botInstance?.config?.settings?.useLegacyPathfinder) return false;
    if (process.env.MCBOT_DISABLE_LIGHT_WALK === '1') return false;
    if (!bot?.entity?.position) return false;
    if (typeof bot.blockAt !== 'function' || typeof bot.setControlState !== 'function' || typeof bot.look !== 'function') {
        return false;
    }
    return parseGoal(goal) != null;
}

module.exports = async function gotoWithTimeout(bot, goal, timeoutMs = 20000, opts = {}) {
    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20000;
    const t0 = Date.now();
    let pfTimeoutMs = ms;

    if (canUseLightWalk(bot, goal, opts)) {
        const res = await walkToGoal(bot, goal, {
            timeoutMs: ms,
            botInstance: opts?.botInstance,
        });
        if (res.ok) return;
        if (res.reason === 'cancelled' || res.reason === 'offline') {
            throw new Error('寻路已取消');
        }
        if (res.reason === 'timeout') {
            throw new Error('寻路超时');
        }
        const remMs = ms - (Date.now() - t0);
        if (opts?.noFallback || remMs < 1200) {
            throw new Error('寻路不可达');
        }
        pfTimeoutMs = remMs;
    }

    if (opts?.noDig && opts?.botInstance?.makeMovements && bot.pathfinder?.setMovements) {
        try {
            const mv = opts.botInstance.makeMovements(true);
            if (mv) {
                mv.canDig = false;
                mv.allow1by1towers = false;
                mv.scafoldingBlocks = [];
                bot.pathfinder.setMovements(mv);
            }
        } catch (_e) { /* ignore */ }
    }

    let timer;
    const pathing = bot.pathfinder.goto(goal);
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('寻路超时')), pfTimeoutMs);
    });
    try {
        await Promise.race([pathing, timeout]);
    } catch (e) {
        try {
            if (bot.pathfinder?.goal === goal) bot.pathfinder.setGoal(null);
        } catch (_) { /* ignore */ }
        pathing.catch(() => {}); // 吞掉败者后续 reject（setGoal(null) 会让它以 GoalChanged 拒绝）
        throw e;
    } finally {
        clearTimeout(timer);
    }
    pathing.catch(() => {}); // 正常胜出时保险吞错
};
