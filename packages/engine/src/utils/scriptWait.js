function sleep(ms, ctx) {
    if (ctx?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const finish = () => {
            clearTimeout(timer);
            ctx?.signal?.removeEventListener('abort', finish);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        ctx?.signal?.addEventListener('abort', finish, { once: true });
    });
}

async function waitForTask(task, ctx) {
    if (!ctx?.signal) return task;
    let cancel;
    const cancelled = new Promise((_, reject) => {
        cancel = () => reject(new Error('脚本已停止'));
        if (ctx.signal.aborted) cancel();
        else ctx.signal.addEventListener('abort', cancel, { once: true });
    });
    try {
        return await Promise.race([task, cancelled]);
    } finally {
        ctx.signal.removeEventListener('abort', cancel);
    }
}

function waitForBotEvent(bot, event, ctx, timeout, match) {
    return new Promise((resolve, reject) => {
        if (ctx.aborted || !bot.entity) return resolve();
        const finish = (value, error) => {
            clearTimeout(timer);
            clearInterval(check);
            bot.removeListener(event, onEvent);
            bot.removeListener('end', cancel);
            ctx.signal?.removeEventListener('abort', cancel);
            if (error) reject(error);
            else resolve(value);
        };
        const cancel = () => finish();
        const onEvent = (value) => {
            if (ctx.aborted || !bot.entity) return cancel();
            try {
                const result = match(value);
                if (result) finish(result);
            } catch (error) {
                finish(null, error);
            }
        };
        const timer = setTimeout(() => finish(null), timeout);
        const check = setInterval(() => {
            if (ctx.aborted || !bot.entity) cancel();
        }, 150);
        ctx.signal?.addEventListener('abort', cancel, { once: true });
        bot.once('end', cancel);
        bot.on(event, onEvent);
    });
}

module.exports = { sleep, waitForBotEvent, waitForTask };
