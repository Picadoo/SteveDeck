function cancelled(message = '任务已取消') {
    return Object.assign(new Error(message), { code: 'TASK_CANCELLED' });
}

function createTaskRun(inst, bot = inst?.bot) {
    const epoch = inst?._epoch;
    const world = inst?._worldEpoch;
    const pending = new Set();
    let stopped = false;
    const current = () => !stopped && !inst?.destroyed && (!inst || !('bot' in inst) || inst.bot === bot)
        && inst?._epoch === epoch && inst?._worldEpoch === world;
    const check = () => { if (!current()) throw cancelled(); };

    function wait(action, ms = 10000, label = '操作', abort) {
        return new Promise((resolve, reject) => {
            check();
            const finish = (error, value) => {
                if (!pending.delete(stop)) return;
                clearTimeout(timer);
                if (!current()) reject(cancelled());
                else if (error) reject(error);
                else resolve(value);
            };
            const stop = (error) => {
                finish(error);
                try { abort?.(); } catch {}
            };
            const timer = setTimeout(() => {
                if (!action) finish();
                else stop(Object.assign(new Error(`${label}超时`), { code: 'TASK_TIMEOUT' }));
            }, ms);
            pending.add(stop);
            if (!action) return;
            try {
                Promise.resolve(action()).then(value => finish(null, value), error => finish(error || Error(`${label}失败`)));
            } catch (error) {
                finish(error || Error(`${label}失败`));
            }
        });
    }

    function cancel() {
        if (stopped) return;
        stopped = true;
        for (const stop of pending) stop(cancelled());
        pending.clear();
    }

    function onCancel(callback) {
        check();
        pending.add(callback);
        return () => pending.delete(callback);
    }

    return { current, check, wait, sleep: ms => wait(null, ms), cancel, onCancel };
}

const worldListeners = new WeakMap();

function watchWorld(inst, reset) {
    const bot = inst.bot;
    const epoch = inst._epoch;
    let world = inst._worldEpoch;
    let group = worldListeners.get(bot);
    if (!group) {
        const callbacks = new Set();
        const dispatch = () => {
            for (const callback of callbacks) {
                try { callback(); } catch (error) { console.error('切换世界时重置任务失败', error); }
            }
        };
        group = { callbacks, dispatch };
        worldListeners.set(bot, group);
        bot.on?.('spawn', dispatch);
    }
    const sync = () => {
        if (inst.bot !== bot || inst._epoch !== epoch || inst.destroyed || world === inst._worldEpoch) return;
        if (!group.callbacks.has(sync)) return;
        world = inst._worldEpoch;
        reset();
    };
    group.callbacks.add(sync);
    inst.cleanupHooks ??= [];
    inst.cleanupHooks.push(() => {
        if (!group.callbacks.delete(sync) || group.callbacks.size) return;
        bot.removeListener?.('spawn', group.dispatch);
        worldListeners.delete(bot);
    });
    return sync;
}

function manualKeyHeld(inst, key) {
    for (const keys of inst?._manualControlStates?.values() || []) {
        if (keys.has(key)) return true;
    }
    return false;
}

function clearOwnedGoal(pathfinder, goal) {
    try {
        if (goal && pathfinder?.goal === goal) pathfinder.setGoal(null);
    } catch {}
}

function confirmationDelay(bot, minimum = 400) {
    const ping = bot.player?.ping ?? bot.players?.[bot.username]?.ping;
    if (!Number.isFinite(ping) || ping <= 0) return minimum;
    return Math.max(minimum, Math.min(5000, ping * 2));
}

async function digBlock(run, bot, block, forceLook) {
    const duration = bot.digTime?.(block);
    const timeout = Number.isFinite(duration) ? Math.max(10000, duration + 5000) : 30000;
    return run.wait(() => bot.dig(block, forceLook), timeout, '挖掘', () => {
        if (bot.targetDigBlock === block) bot.stopDigging?.();
    });
}

module.exports = { createTaskRun, watchWorld, manualKeyHeld, clearOwnedGoal, confirmationDelay, digBlock, cancelled };
