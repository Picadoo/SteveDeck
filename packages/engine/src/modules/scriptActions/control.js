// 脚本动作：控制/等待类（wait/wait_spawn/wait_until/stop）
const { waitForBotEvent } = require('../../utils/scriptWait');

module.exports = {
    async wait(deps, step, ctx) {
        const { emitLog, sleep } = deps;
        const ms = (Number(step.s) || Number(step.seconds) || 1) * 1000;
        emitLog(`等待 ${ms / 1000}秒`);
        const end = Date.now() + ms;
        while (Date.now() < end && !ctx.aborted) {
            await sleep(Math.min(500, end - Date.now()), ctx);
        }
    },

    async wait_spawn(deps, step, ctx) {
        const { bot, emitLog, sleep, SPAWN_TIMEOUT } = deps;
        if (ctx.aborted || !bot.entity) return;
        emitLog('等待重生...');
        const timeout = (Number(step.timeout) * 1000) || SPAWN_TIMEOUT;
        const spawned = await waitForBotEvent(bot, 'spawn', ctx, timeout, () => true);
        if (ctx.aborted || !bot.entity || spawned === undefined) return;
        if (!spawned) throw new Error('等待重生超时');
        await sleep(1000, ctx);
    },

    async wait_until(deps, step, ctx) {
        const { emitLog, pollUntil, evalCondition } = deps;
        const cond = step.cond ?? step.condition;
        if (cond == null || !String(cond).trim()) throw new Error('wait_until 缺少条件');
        const timeout = (Number(step.timeout) || 60) * 1000;
        emitLog(`等待条件: ${cond}`);
        const ok = await pollUntil(() => evalCondition(cond), timeout, ctx);
        if (!ok && !ctx.aborted) emitLog(`条件等待超时: ${cond}`);
    },

    async stop(deps, _step, ctx) {
        deps.emitLog('脚本主动停止');
        ctx.aborted = true;
    },
};
