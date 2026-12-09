// 防挂机踢（微动保活）：
// - lite 假人默认开启（除非显式 settings.antiAfk === false）
// - 普通模式按需开启（settings.antiAfk === true），未开启时不创建任何定时器（零常驻开销）
// - 活跃执行挖矿/农场/追怪/跟随/寻路/身体动作时自动让位，不干扰正常操作
module.exports = (botInstance) => {
    const bot = botInstance.bot;
    let timer = null;
    let actionReleaseTimer = null;
    let active = false;
    let cleaned = false;

    const releaseKeys = () => {
        try { bot?.setControlState?.('jump', false); } catch (_e) { /* ignore */ }
        try { bot?.setControlState?.('sneak', false); } catch (_e) { /* ignore */ }
    };

    const isTaskBusy = () => {
        if (botInstance.isBodyBusy?.()) return true;
        if (
            botInstance.autoMineTask?.active ||
            botInstance.farmTask?.active ||
            botInstance.mobHunterTask?.active ||
            botInstance.followTask?.active
        ) {
            return true;
        }
        if (botInstance._lightWalkActive) return true;
        if (botInstance._pathfinderLoaded && bot?.pathfinder?.goal) return true;
        return false;
    };

    const act = () => {
        try {
            if (cleaned || !active || !bot?.entity) return;
            if (isTaskBusy()) return;
            const pick = Math.random();
            if (pick < 0.34) {
                const yaw = (bot.entity.yaw || 0) + (Math.random() - 0.5) * 0.8;
                bot.look(yaw, bot.entity.pitch || 0, false).catch(() => {});
                try { bot.swingArm?.('right'); } catch (_e) { /* ignore */ }
            } else if (pick < 0.67) {
                bot.setControlState('sneak', true);
                if (actionReleaseTimer) clearTimeout(actionReleaseTimer);
                actionReleaseTimer = setTimeout(() => {
                    actionReleaseTimer = null;
                    if (cleaned) return;
                    try { bot.setControlState('sneak', false); } catch (_e) { /* ignore */ }
                }, 250);
            } else {
                bot.setControlState('jump', true);
                if (actionReleaseTimer) clearTimeout(actionReleaseTimer);
                actionReleaseTimer = setTimeout(() => {
                    actionReleaseTimer = null;
                    if (cleaned) return;
                    try { bot.setControlState('jump', false); } catch (_e) { /* ignore */ }
                }, 250);
            }
        } catch (_e) { /* 动作失败无所谓，下轮再试 */ }
    };

    const schedule = () => {
        if (cleaned || !active) return;
        const delay = (90 + Math.random() * 120) * 1000; // 1.5~3.5 分钟随机，错开固定节拍
        timer = setTimeout(() => {
            timer = null;
            act();
            schedule();
        }, delay);
    };

    const start = () => {
        if (cleaned || active) return;
        active = true;
        schedule();
    };

    const stop = () => {
        active = false;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        if (actionReleaseTimer) {
            clearTimeout(actionReleaseTimer);
            actionReleaseTimer = null;
        }
        releaseKeys();
    };

    botInstance.setAntiAfk = (on) => {
        if (on) start();
        else stop();
    };

    const s = botInstance.config?.settings;
    const initialOn = s?.lite ? s?.antiAfk !== false : !!s?.antiAfk;
    if (initialOn) start();

    botInstance.cleanupHooks = botInstance.cleanupHooks || [];
    botInstance.cleanupHooks.push(() => {
        cleaned = true;
        stop();
        delete botInstance.setAntiAfk;
    });
};
