const { closestName } = require('../utils/closestName');

module.exports = (botInstance) => {
    const bot = botInstance.bot;

    const emitLog = (msg) => botInstance.uiLog(msg);

    botInstance.trashCleanerTask = {
        active: false,
        trashItems: [], // 垃圾黑名单，例如 ['cobblestone', 'dirt', 'gravel']
        timer: null
    };

    // 运行统计：模块页展示扫描节奏与已清理数量（此前只有丢弃时的日志，闲时像没在工作）
    const stats = { cleanedStacks: 0, lastCleanAt: 0, lastItem: null };
    botInstance.getTrashStats = () => {
        const t = botInstance.trashCleanerTask;
        const recent = Date.now() - stats.lastCleanAt < 12000;
        return {
            activity: recent
                ? `丢弃 ${stats.lastItem}`
                : `监视中（黑名单 ${t.trashItems.length} 项）`,
            cleaned: stats.cleanedStacks,
        };
    };

    // 执行清理的函数（带防重入锁 + 过滤空黑名单项防误清空整个背包）
    let cleaning = false;
    const cleanInventory = async () => {
        if (cleaning || !botInstance.trashCleanerTask.active || !bot.inventory || !bot.entity) return;
        if (botInstance.isBodyBusy?.()) return;
        const patterns = (botInstance.trashCleanerTask.trashItems || [])
            .map((t) => String(t ?? '').toLowerCase().trim())
            .filter(Boolean);
        if (patterns.length === 0) return;

        cleaning = true;
        try {
            // 获取当前背包所有物品
            const items = bot.inventory.items();

            for (const item of items) {
                if (!botInstance.trashCleanerTask.active || !bot.entity) break;
                // 检查物品名是否在黑名单中（已过滤空串，杜绝 "".includes("") 误丢全背包）
                const itemName = String(item.name || '').toLowerCase();
                const isTrash = patterns.some((p) => itemName.includes(p));

                if (isTrash) {
                    try {
                        // 打印日志并丢弃整叠物品
                        emitLog(`自动清理: 丢弃 ${item.name} x${item.count}`);

                        await bot.tossStack(item);
                        stats.cleanedStacks++;
                        stats.lastCleanAt = Date.now();
                        stats.lastItem = `${item.name} x${item.count}`;
                        // 稍微等待一下，防止丢弃动作太快导致封号或出错
                        await new Promise(resolve => setTimeout(resolve, 500));
                    } catch (err) {
                        console.error(`[清理失败] ${item.name}:`, err.message);
                    }
                }
            }
        } finally {
            cleaning = false;
        }
    };

    // 开关控制
    botInstance.toggleTrashCleaner = (active, items = []) => {
        const cleanedItems = (Array.isArray(items) ? items : [])
            .map((raw) => String(raw ?? '').trim())
            .filter(Boolean);
        botInstance.trashCleanerTask.active = active;
        botInstance.trashCleanerTask.trashItems = cleanedItems;

        if (active) {
            // 拼写体检：items 走子串匹配，拼错（如 rotten_flsh）只会永远匹配不到、静默不干活——
            // 开启时就把匹配不到任何物品的条目点名出来 + 就近建议
            try {
                const mc = botInstance.getMcData?.();
                if (mc?.itemsArray) {
                    const names = mc.itemsArray.map(i => i.name);
                    for (const raw of items) {
                        const k = String(raw).toLowerCase().trim();
                        if (k && !names.some(n => n.includes(k))) {
                            const tip = closestName(k, names);
                            emitLog(`⚠ 「${raw}」匹配不到任何物品${tip ? `——是不是想填 ${tip}？` : ''}`);
                        }
                    }
                }
            } catch (_e) { /* 校验失败不挡功能 */ }
            emitLog("自动清理开启：将定期清理指定垃圾");
            // 每 10 秒扫描一次背包
            if (botInstance.trashCleanerTask.timer) {
                clearInterval(botInstance.trashCleanerTask.timer);
                // 先把旧句柄从全局 timers 摘掉，避免反复 toggle 让数组无限膨胀（参考 auto_use 的 splice 模式）
                if (Array.isArray(botInstance.timers)) {
                    const i = botInstance.timers.indexOf(botInstance.trashCleanerTask.timer);
                    if (i >= 0) botInstance.timers.splice(i, 1);
                }
            }
            botInstance.trashCleanerTask.timer = setInterval(cleanInventory, 10000);

            // 修复内存泄漏: 将定时器ID添加到追踪列表
            botInstance.timers = botInstance.timers || [];
            botInstance.timers.push(botInstance.trashCleanerTask.timer);

            // 立即执行一次
            cleanInventory();
        } else {
            emitLog("自动清理已关闭");
            if (botInstance.trashCleanerTask.timer) {
                clearInterval(botInstance.trashCleanerTask.timer);
                // E7：关闭路径同样从全局 timers 摘除句柄（开启路径已有同样的 splice），防反复开关累积
                if (Array.isArray(botInstance.timers)) {
                    const i = botInstance.timers.indexOf(botInstance.trashCleanerTask.timer);
                    if (i >= 0) botInstance.timers.splice(i, 1);
                }
                botInstance.trashCleanerTask.timer = null;
            }
        }
    };

    // 添加清理钩子
    botInstance.cleanupHooks = botInstance.cleanupHooks || [];
    botInstance.cleanupHooks.push(() => {
        botInstance.trashCleanerTask.active = false;
        if (botInstance.trashCleanerTask.timer) {
            clearInterval(botInstance.trashCleanerTask.timer);
            botInstance.trashCleanerTask.timer = null;
        }
    });
};
