// 脚本动作：GUI 交互类（interact/click_slot/close_gui/wait_gui_item/find_and_click_slot）
// GUI 操作前统一 waitForGuiReady（槽位稳定两拍才算加载完），操作后复检 aborted/bot.entity——
// 点击/等待期间断连是常态，直接读 currentWindow 会炸。
const { findMatchingSlot } = require('../../utils/guiMatch');
const { waitForTask } = require('../../utils/scriptWait');

async function clickSlot(deps, step, ctx, byName) {
    const { bot, botInstance, emitLog, emitVars, sleep, waitForGuiReady } = deps;
    const win = bot.currentWindow;
    if (ctx.aborted || !bot.entity) return;
    if (!win) { emitLog('没有打开界面，跳过'); return; }
    const world = botInstance._worldEpoch;
    const windowId = win.id;
    const ready = await waitForGuiReady(ctx, win);
    if (ctx.aborted || !bot.entity) return;
    if (!ready || bot.currentWindow !== win || win.id !== windowId || botInstance._worldEpoch !== world) {
        throw new Error('窗口已切换或未就绪，已取消点击');
    }
    let slot = String(step.slot ?? '').trim() ? Number(step.slot) : NaN;
    const button = Number(step.button ?? 0);
    if (byName) {
        slot = findMatchingSlot(win.slots, step.item || '', {
            matchLore: step.matchLore === true || step.matchLore === 'true',
            slotFrom: step.slotFrom !== undefined ? Number(step.slotFrom) : undefined,
            slotTo: step.slotTo !== undefined ? Number(step.slotTo) : undefined,
        });
        if (slot < 0) { emitLog(`界面中未找到: ${step.item}`); return; }
    }
    if (typeof botInstance.clickWindowSlot !== 'function') throw new Error('窗口点击功能不可用');
    emitLog(byName ? `点击「${step.item}」@ 槽位${slot}` : `点击槽位 ${slot}`);
    await waitForTask(botInstance.clickWindowSlot(slot, button, 0, windowId), ctx);
    if (ctx.aborted || !bot.entity || botInstance._worldEpoch !== world) return;
    if (byName && step.save_slot) {
        botInstance._scriptVars[step.save_slot] = slot;
        emitVars();
    }
    await sleep(300, ctx);
    if (!ctx.aborted && bot.entity && botInstance._worldEpoch === world && bot.currentWindow) {
        await waitForGuiReady(ctx);
    }
}

module.exports = {
    async interact(deps, step, ctx) {
        const { bot, goals, emitLog, sleep, gotoWithTimeout, waitForGuiReady, GUI_WAIT_MS } = deps;
        const world = deps.botInstance._worldEpoch;
        const cancelled = () => ctx.aborted || !bot.entity || world !== deps.botInstance._worldEpoch;
        if (cancelled()) return;
        const targetName = step.target || step.name;
        emitLog(`右键: ${targetName}`);
        const entity = bot.nearestEntity((e) => {
            if (e === bot.entity) return false;
            const name = (e.customName || e.username || e.name || '').toString()
                .replace(/§./gi, '').toLowerCase();
            return name.includes(String(targetName).toLowerCase()) || String(e.id) === String(targetName);
        });
        if (!entity) throw new Error(`未找到实体: ${targetName}`);
        await gotoWithTimeout(new goals.GoalFollow(entity, 2));
        if (cancelled()) return;
        await bot.lookAt(entity.position.offset(0, (entity.height || 1.8) * 0.8, 0), true);
        if (cancelled()) return;
        bot.swingArm('right');
        if (bot.activateEntity) {
            await bot.activateEntity(entity);
        } else if (bot.activateEntityAt) {
            await bot.activateEntityAt(entity, entity.position);
        }
        if (cancelled()) return;
        await sleep(GUI_WAIT_MS, ctx);
        if (!cancelled() && bot.currentWindow) await waitForGuiReady(ctx);
    },

    async click_slot(deps, step, ctx) {
        return clickSlot(deps, step, ctx, false);
    },

    async close_gui(deps, _step, ctx) {
        const { bot, botInstance, emitLog, sleep } = deps;
        const win = bot.currentWindow;
        if (!win || ctx.aborted || !bot.entity) return;
        emitLog('关闭界面');
        if (!botInstance.closeGui?.(win.id)) throw new Error('窗口已切换或无法关闭');
        await sleep(200, ctx);
    },

    async wait_gui_item(deps, step, ctx) {
        const { bot, emitLog, pollUntil } = deps;
        const itemName = step.item || '';
        const timeout = (Number(step.timeout) || 10) * 1000;
        const matchLore = step.matchLore === true || step.matchLore === 'true';
        emitLog(`等待界面物品: ${itemName}`);
        // 按「显示名(+可选 lore)」匹配，与 find_and_click_slot 一致。
        // 原来只比 item.name(物品 id，如 paper/clock)，永远匹配不到中文显示名 → 必然超时。
        const found = await pollUntil(() => {
            if (!bot.currentWindow) return false;
            return findMatchingSlot(bot.currentWindow.slots, itemName, { matchLore }) >= 0;
        }, timeout, ctx);
        if (!found && !ctx.aborted && bot.entity) emitLog(`超时未找到: ${itemName}`);
    },

    async find_and_click_slot(deps, step, ctx) {
        return clickSlot(deps, step, ctx, true);
    },
};
