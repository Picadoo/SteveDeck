const { cleanName, customName } = require('./items');
const { confirmationDelay, createTaskRun } = require('./taskRun');

const MAX_USES = 4096;
const RESPONSE_MS = 12000;

function labels(values, limit) {
    if (!Array.isArray(values) || values.length > limit) throw new Error('批量使用的物品或按钮列表无效');
    return Array.from(values, value => {
        if (typeof value !== 'string' || value.length > 128 || !cleanName(value).trim()) {
            throw new Error('批量使用需要完整的物品名和按钮名');
        }
        return cleanName(value).trim();
    });
}

function parseBatch(batch) {
    const items = labels(batch?.items, 32);
    const buttons = labels(batch.buttons === undefined ? [] : batch.buttons, 4);
    if (!items.length || new Set(items).size !== items.length || new Set(buttons).size !== buttons.length) {
        throw new Error('批量使用需要至少一个目标，物品名和按钮名各自不能重复');
    }
    return { items, buttons };
}

function nextButton(win, buttons, start) {
    const end = win.inventoryStart;
    if (!Array.isArray(win.slots) || !Number.isInteger(end) || end < 1 || end > win.slots.length) return null;
    let match = null;
    for (let slot = 0; slot < end; slot++) {
        const item = win.slots[slot];
        if (!item) continue;
        const index = buttons.indexOf(customName(item).trim(), start);
        if (index < 0) continue;
        if (match) throw new Error('界面有多个匹配按钮，已暂停');
        match = { slot, index };
    }
    return match;
}

async function useItemBatch({ bot, botInstance, emitLog }, batch, ctx) {
    const { items, buttons } = parseBatch(batch);
    const run = createTaskRun(botInstance, bot);
    const intent = botInstance._autoGuiIntent;
    const world = botInstance._worldEpoch;
    const settleMs = confirmationDelay(bot, 600);
    let lock;
    const check = () => {
        run.check();
        if (ctx.aborted || !bot.entity || bot._client?.ended || bot.health <= 0) throw new Error('角色不可用');
        if (intent !== botInstance._autoGuiIntent || botInstance._manualControlActive) throw new Error('玩家已接管操作');
        if (lock !== undefined && botInstance.bodyBusy !== lock) throw new Error('其他任务已接管操作');
        if (bot.inventory.selectedItem || bot.currentWindow?.selectedItem) throw new Error('光标上有物品');
    };
    const scan = (inventory = bot.inventory) => {
        const counts = new Map();
        let first;
        let priority = items.length;
        let total = 0;
        for (const item of inventory.items()) {
            const name = customName(item).trim();
            const index = items.indexOf(name);
            if (index < 0) continue;
            if (!Number.isSafeInteger(item.count) || item.count < 1) throw new Error('背包数量异常');
            if (index < priority || (index === priority && item === bot.heldItem)) {
                first = item;
                priority = index;
            }
            counts.set(name, (counts.get(name) || 0) + item.count);
            total += item.count;
        }
        return { first, counts, total };
    };
    const ensureFree = () => {
        check();
        if (bot.currentWindow) throw new Error('已有窗口打开，请先核对界面');
        if (bot.inventory.emptySlotCount() <= 0) throw new Error('背包已满，请先腾出空位');
    };
    async function useOnce(name, before) {
        const held = bot.heldItem;
        let opened;
        const onOpen = win => { if (bot.currentWindow === win) opened = win; };
        bot.on('windowOpen', onOpen);
        try {
            bot.activateItem();
            return await confirm(name, before, () => opened);
        } finally {
            bot.removeListener('windowOpen', onOpen);
            if (run.current() && !ctx.aborted && intent === botInstance._autoGuiIntent && !botInstance._manualControlActive
                && botInstance.bodyBusy === lock && bot.usingHeldItem && bot.heldItem === held && !bot.currentWindow) {
                bot.deactivateItem();
            }
        }
    }
    async function confirm(name, before, opened) {
        let deadline = Date.now() + RESPONSE_MS;
        let stableSince = null;
        let stableCount;
        let next = 0;
        let candidate;
        let lastClicked;
        const stable = (after, delay) => {
            if (after >= before || after !== stableCount) stableSince = null;
            stableCount = after;
            if (after >= before) return false;
            stableSince ??= Date.now();
            return Date.now() - stableSince >= delay;
        };
        while (Date.now() < deadline) {
            await run.sleep(150);
            check();
            const win = bot.currentWindow;
            if (!win) {
                candidate = null;
                const after = scan().counts.get(name) || 0;
                if (stable(after, next < buttons.length ? Math.max(1500, settleMs) : settleMs)) return before - after;
                continue;
            }
            if (win !== opened()) {
                stableSince = null;
                candidate = null;
                continue;
            }
            const match = nextButton(win, buttons, next);
            if (!match) {
                candidate = null;
                if (win !== lastClicked || next !== buttons.length) {
                    stableSince = null;
                    continue;
                }
                if (stable(scan(win).counts.get(name) || 0, settleMs)) {
                    if (!botInstance.closeGui(win.id)) throw new Error('无法关闭已确认的菜单');
                    deadline = Date.now() + RESPONSE_MS;
                    lastClicked = null;
                    stableSince = null;
                }
                continue;
            }
            stableSince = null;
            if (candidate?.win !== win || candidate.slot !== match.slot || candidate.index !== match.index) {
                candidate = { ...match, win, since: Date.now() };
                continue;
            }
            if (Date.now() - candidate.since < 300) continue;
            next = match.index + 1;
            lastClicked = typeof win.items === 'function' && scan(win).counts.get(name) === before ? win : null;
            await run.wait(() => botInstance.clickWindowSlot(match.slot, 0, 0, win.id, true), 7000, '窗口点击');
            deadline = Date.now() + RESPONSE_MS;
        }
        throw new Error(bot.currentWindow ? '未确认界面已完成，请检查菜单' : '未确认背包数量减少，未重复使用');
    }

    let confirmed = 0;
    ctx.signal?.addEventListener('abort', run.cancel, { once: true });
    bot.once('login', run.cancel);
    bot.once('respawn', run.cancel);
    try {
        for (let uses = 0; ; uses++) {
            check();
            if (bot.currentWindow) throw new Error('已有窗口打开，请先核对界面');
            let inventory = scan();
            if (!inventory.total) {
                const until = Date.now() + (confirmed ? RESPONSE_MS : Math.max(2000, settleMs));
                while (!inventory.total && Date.now() < until) {
                    await run.sleep(300);
                    check();
                    if (bot.currentWindow) throw new Error('复查时出现新窗口，请核对界面');
                    inventory = scan();
                }
                if (!inventory.total) {
                    emitLog(confirmed ? `批量使用完成，已确认消耗 ${confirmed} 件，目标剩余 0 件` : '背包中未匹配到目标物品，未执行使用');
                    return;
                }
            }
            ensureFree();
            if (uses >= MAX_USES) throw new Error('达到单次批量使用上限');
            botInstance.setBodyBusy((buttons.length + 2) * (RESPONSE_MS + 7000));
            lock = botInstance.bodyBusy;
            const item = inventory.first;
            const name = customName(item).trim();
            if (bot.heldItem !== item) await run.wait(() => bot.equip(item, 'hand'), 8000, '切换手持物');
            await run.sleep(confirmationDelay(bot, 200));
            ensureFree();
            const before = scan().counts.get(name);
            if (!before || before !== inventory.counts.get(name) || customName(bot.heldItem).trim() !== name) {
                throw new Error('手持物或背包已变化，已暂停');
            }
            confirmed += await useOnce(name, before);
            if (uses % 10 === 0) emitLog(`批量使用已确认 ${confirmed} 件，正在复查背包`);
        }
    } catch (error) {
        if (ctx.aborted) return;
        let remaining = '剩余数量待核对';
        if (run.current() && !bot.currentWindow && !bot.inventory.selectedItem) {
            try { remaining = `目标剩余 ${scan().total} 件`; } catch {}
        }
        throw new Error(`批量使用未完成，已确认 ${confirmed} 件，${remaining}。${error.message}`);
    } finally {
        ctx.signal?.removeEventListener('abort', run.cancel);
        bot.removeListener('login', run.cancel);
        bot.removeListener('respawn', run.cancel);
        if (botInstance.bot === bot && botInstance._worldEpoch === world && lock !== undefined && botInstance.bodyBusy === lock) {
            botInstance.bodyBusy = 0;
        }
        run.cancel();
    }
}

module.exports = { parseBatch, useItemBatch };
