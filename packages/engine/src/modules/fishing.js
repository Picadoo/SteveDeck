const { createTaskRun, watchWorld } = require('../utils/taskRun');

const installVanilla = (botInstance) => {
    const bot = botInstance.bot;
    let run;
    let loopTimer;
    let cast;
    let missingSince;
    let disposed = false;
    const isRod = item => item?.name?.includes('fishing_rod');
    const live = owner => owner?.current() && botInstance.fishingActive && !disposed;
    const ready = owner => live(owner) && bot.entity?.position && bot.inventory && !botInstance.isBodyBusy?.();

    const emitLog = (msg) => botInstance.uiLog(msg);

    // 运行统计：模块页展示抛竿/上钩与当前状态（此前钓鱼开着完全无反馈）
    const stats = { casts: 0, catches: 0, startedAt: 0, phase: '' };
    botInstance.getFishingStats = () => ({
        activity: stats.phase || '准备中…',
        casts: stats.casts,
        catches: stats.catches,
        runTime: stats.startedAt ? Math.round((Date.now() - stats.startedAt) / 60000) : 0,
    });

    function reel(owner) {
        if (!cast || cast !== owner) return;
        cast = null;
        if (!ready(owner) || ('heldItem' in bot && !isRod(bot.heldItem))) return;
        try { Promise.resolve(bot.activateItem()).catch(() => {}); } catch {}
    }

    function stop() {
        clearTimeout(loopTimer);
        loopTimer = null;
        cast = null;
        missingSince = null;
        run?.cancel();
        run = null;
    }

    function schedule(owner, ms) {
        if (!live(owner)) return;
        clearTimeout(loopTimer);
        loopTimer = setTimeout(() => {
            if (owner !== run) return;
            loopTimer = null;
            void fishingLoop(owner);
        }, ms);
    }

    const syncWorld = watchWorld(botInstance, () => {
        if (!run || !botInstance.fishingActive) return;
        stop();
        run = createTaskRun(botInstance, bot);
        stats.phase = '等待世界加载…';
        schedule(run, 500);
    });

    async function fishingLoop(owner) {
        syncWorld();
        if (!live(owner)) return;
        let delay = 2000;
        try {
            if (!ready(owner)) {
                stats.phase = '等待角色就绪…';
                delay = 500;
                return;
            }
            const rods = bot.inventory.items().filter(isRod);
            let rod = rods[0];
            if (!rod) {
                missingSince ??= Date.now();
                stats.phase = '等待鱼竿同步…';
                if (Date.now() - missingSince < 5000) return;
                stop();
                botInstance.fishingActive = false;
                botInstance.config.settings ??= {};
                botInstance.config.settings.fishing = false;
                emitLog('背包无鱼竿，已自动关闭钓鱼模块');
                botInstance.saveConfig?.();
                return;
            }
            missingSince = null;
            if (rods.length > 1 && (rod.nbt?.value?.Damage?.value || 0) >= (rod.maxDurability || 65) - 5) {
                emitLog('鱼竿耐久不足，切换备用鱼竿');
                rod = rods[1];
            }
            await owner.wait(() => bot.equip(rod, 'hand'), 8000, '装备鱼竿');
            if (!ready(owner) || ('heldItem' in bot && !isRod(bot.heldItem))) return;
            stats.casts++;
            stats.phase = '等待咬钩…';
            cast = owner;
            await owner.wait(() => bot.fish(), 60000, '钓鱼');
            if (!live(owner) || !bot.entity) return;
            stats.catches++;
            stats.phase = '收线！重新抛竿…';
            delay = 100;
        } catch (error) {
            if (!live(owner)) return;
            if (cast === owner && error.code === 'TASK_TIMEOUT') {
                reel(owner);
                stats.phase = '60s 无鱼上钩，重新抛竿…';
            } else {
                const message = String(error?.message ?? error);
                stats.phase = `出错重试：${message.slice(0, 40)}`;
                emitLog(`钓鱼出错: ${message}`);
            }
        } finally {
            if (cast === owner) cast = null;
            syncWorld();
            schedule(owner, delay);
        }
    }

    botInstance.setFishing = (state, options = {}) => {
        if (state && options.mode && options.mode !== 'vanilla') throw Error('当前服务器未提供该钓鱼模式');
        if (disposed || botInstance.bot !== bot) return;
        if (!state) {
            reel(run);
            stop();
            botInstance.fishingActive = false;
            return;
        }
        if (live(run)) return;
        stop();
        botInstance.fishingActive = true;
        run = createTaskRun(botInstance, bot);
        Object.assign(stats, { casts: 0, catches: 0, startedAt: Date.now(), phase: '准备抛竿…' });
        void fishingLoop(run);
    };

    // 清理：断线/停止时关闭钓鱼并清掉悬挂定时器（此前本模块完全没有清理）
    botInstance.cleanupHooks = botInstance.cleanupHooks || [];
    botInstance.cleanupHooks.push(() => {
        disposed = true;
        stop();
        if (botInstance.bot === bot) botInstance.fishingActive = false;
    });
};

module.exports = inst => {
    installVanilla(inst);
    inst.scanFishingPond = () => require('./fishing_pond').scanFishingPond(inst.bot);
    require('../adapters').getServerAdapter(inst.config)?.installFishing?.(inst);
};
