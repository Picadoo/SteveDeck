// 寻路助手：带超时；非破坏地面行走优先走轻量只读寻路（lightWalk），不可达或破坏模式无缝回退 pathfinder。
// 修复面：pathfinder.goto 对「不可达目标」可能永不 resolve/reject —— 裸 await 会永久挂起调用方
//（automine 卡死在 APPROACH/ADVANCE、openContainerAt 永久挂死等）。超时一律以 throw 形式暴露，
// 由调用方按各自语义处理（熔断/跳过/继续尝试开箱）。
const { parseGoal, walkToGoal } = require('./lightWalk');
const { createTaskRun, clearOwnedGoal, cancelled } = require('./taskRun');
const paths = new WeakMap();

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
    const deadline = Date.now() + ms;
    const run = createTaskRun(opts?.botInstance, bot);
    run.check();
    const signal = opts?.signal;
    if (signal?.aborted) throw cancelled();
    const detach = opts?.taskRun?.onCancel(run.cancel);
    signal?.addEventListener?.('abort', run.cancel, { once: true });
    paths.get(bot)?.cancel();
    paths.set(bot, run);
    let pathfinder;
    let cancelWalk;
    const current = () => run.current() && paths.get(bot) === run;
    const release = () => {
        cancelWalk?.();
        cancelWalk = null;
        if (paths.get(bot) !== run) return;
        paths.delete(bot);
        clearOwnedGoal(pathfinder, goal);
    };
    const onSpawn = () => { if (!run.current()) run.cancel(); };
    bot.on?.('spawn', onSpawn);
    try {
        if (canUseLightWalk(bot, goal, opts)) {
            const res = await run.wait(() => walkToGoal(bot, goal, {
                timeoutMs: ms,
                botInstance: opts?.botInstance,
                signal: { get cancelled() { return !current(); } },
                onCancelHook: cancel => { cancelWalk = cancel; },
            }), ms, '寻路', release);
            cancelWalk = null;
            if (!current() || res.reason === 'cancelled' || res.reason === 'offline') throw cancelled();
            if (res.ok) return;
            if (res.reason === 'timeout') throw new Error('寻路超时');
            if (opts?.noFallback || deadline - Date.now() < 1200) throw new Error('寻路不可达');
        }

        pathfinder = bot.pathfinder;
        if (opts?.noDig && opts.botInstance?.makeMovements && pathfinder?.setMovements) {
            try {
                const mv = opts.botInstance.makeMovements(true);
                if (mv) {
                    mv.canDig = false;
                    mv.allow1by1towers = false;
                    mv.scafoldingBlocks = [];
                    pathfinder.setMovements(mv);
                }
            } catch (_e) { /* ignore */ }
        }
        await run.wait(() => pathfinder.goto(goal), Math.max(1, deadline - Date.now()), '寻路', release);
        if (!current() || (pathfinder.goal && pathfinder.goal !== goal)) throw cancelled();
    } catch (error) {
        if (error?.code === 'TASK_CANCELLED' || error?.name === 'GoalChanged' || error?.name === 'PathStopped') {
            throw cancelled('寻路已取消');
        }
        throw error;
    } finally {
        detach?.();
        signal?.removeEventListener?.('abort', run.cancel);
        bot.removeListener?.('spawn', onSpawn);
        release();
    }
};
