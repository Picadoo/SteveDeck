// 定制 GUI 只解析静态组件和原版 ItemStack 数据，不解释/执行服务器 YAML 中的函数。
const path = require('path');
const { createHash } = require('crypto');
const { encodeDragonEvent } = require('./dragoncore_codec');
const { getDragonCore } = require('./dragoncore/runtime');
const { getProfile } = require('./dragoncore/profiles');
const requestedRevision = Symbol('requestedRevision');
const menuCursors = new WeakMap();
const plain = s => String(s || '').replace(/§./g, '').replace(/&[0-9a-fk-or]/gi, '').trim();
const fingerprint = value => createHash('sha256').update(value).digest('hex');
function inventoryItem(item) {
    if (!item) return null;
    const display = item.nbt?.value?.display?.value;
    return { name: plain(display?.Name?.value) || item.displayName || item.name, count: item.count,
        texture: item.name,
        lore: (display?.Lore?.value?.value || []).map(plain).join('\n'),
        fingerprint: fingerprint(JSON.stringify([item.type,item.metadata,item.count,item.nbt])) };
}
function applyCursorPacket(bot, packet) {
    if (packet.windowId !== -1 || packet.slot !== -1) return;
    const mf = path.dirname(require.resolve('mineflayer'));
    const Item = require(require.resolve('prismarine-item', { paths: [mf] }))(bot.registry || bot.version);
    bot.inventory.selectedItem = Item.fromNotch(packet.item);
    if (bot.inventory.selectedItem && !bot.currentWindow) {
        menuCursors.set(bot, { client: bot._client, item: bot.inventory.selectedItem });
    } else menuCursors.delete(bot);
    if (bot.currentWindow) bot.currentWindow.selectedItem = bot.inventory.selectedItem;
}
function clearMenuCursor(bot, client) {
    const cursor = menuCursors.get(bot);
    if (!cursor || cursor.client !== client) return;
    if (bot.inventory?.selectedItem === cursor.item) bot.inventory.selectedItem = null;
    menuCursors.delete(bot);
}
let proto;
function itemData(data, bot) {
    if (!data || data.length < 2 || data.length > 131072) throw new Error('物品数据长度无效');
    if (!proto) {
        const mf = path.dirname(require.resolve('mineflayer'));
        proto = require(require.resolve('minecraft-protocol', { paths: [mf] })).createDeserializer({ state: 'play', isServer: false, version: '1.12.2' }).proto;
    }
    const { value, size } = proto.read(data, 0, 'slot');
    if (size !== data.length) throw new Error('物品数据未完整解析');
    if (value.blockId < 0) return null;
    const display = value.nbtData?.value?.display?.value;
    return { name: plain(display?.Name?.value) || bot?.registry?.items[value.blockId]?.displayName || `物品 ${value.blockId}`,
        texture: bot?.registry?.items?.[value.blockId]?.name || bot?.registry?.itemsById?.[value.blockId]?.name,
        count: value.itemCount, lore: (display?.Lore?.value?.value || []).slice(0, 80).map(plain).join('\n'), fingerprint: fingerprint(data) };
}
function readVexSlots(entries, bot) {
    const slots = [];
    for (const entry of entries) {
        if (!entry.startsWith('[slo]') || slots.length >= 256) continue;
        const f = entry.slice(5).split('<&>'), id = Number(f[0]);
        if (!Number.isInteger(id) || id < 0 || id > 100000) continue;
        try {
            const bytes = JSON.parse(f[3]);
            if (!Array.isArray(bytes) || bytes.length > 131072 || !bytes.every(n => Number.isInteger(n) && n >= -128 && n <= 255)) throw new Error('invalid bytes');
            slots.push({ key: String(id), kind: 'vex', label: `格子 ${id}`, item: itemData(Buffer.from(bytes), bot), loaded: true, clickable: true });
        } catch (_) { slots.push({ key: String(id), kind: 'vex', label: `格子 ${id}（解析失败）`, loaded: false, clickable: false }); }
    }
    return slots;
}
function dragonMenu(inst, guiName, loadItems = true) {
    const configs = (inst.bot?._client ? getDragonCore(inst).state : inst._vexMenuState)?.dragonConfigs || {};
    const entry = Object.entries(configs).find(([name]) => name.toLowerCase() === `gui/${guiName}.yml`.toLowerCase());
    if (!entry) throw new Error('已收到龙核心界面，但缺少对应配置');
    const slots = [], texts = [];
    let component = null;
    for (const line of entry[1].text.split(/\r?\n/)) {
        const heading = line.match(/^([^\s#][^:]*):\s*$/);
        if (heading) { component = { name: heading[1] }; continue; }
        if (!component) continue;
        const field = line.match(/^ {2}(identifier|texts):\s*(.+)$/);
        if (!field) continue;
        const value = field[2].replace(/^(['"])(.*)\1$/, '$2').trim();
        if (field[1] === 'identifier' && component.name.endsWith('_slot') && /^[A-Za-z0-9_\u00C0-\u024F\u0400-\u04FF\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF -]{1,120}$/.test(value)) {
            slots.push({ key: value, kind: /^container_\d+$/.test(value) ? 'inventory' : 'dragon',
                label: /^container_/.test(value) ? component.name.replace(/_slot$/, '') : value.replace(/槽位$/, ''),
                loaded: false, clickable: !/^container_/.test(value) || /^container_(?:[5-9]|[1-3]\d|4[0-4])$/.test(value) });
        } else if (field[1] === 'texts' && component.name.endsWith('_label') && !/方法\.|界面变量|[(){}]/.test(value)) texts.push(plain(value));
    }
    const menu = { provider: 'dragoncore', guiName, title: getProfile(inst.config)?.guiTitle?.(guiName) || guiName,
        buttons: [], texts: [...new Set(texts)], slots: slots.slice(0, 128), hasInput: false };
    return loadItems ? refreshDragonMenu(inst, menu) : menu;
}
function slotReceipt(menu, slots, key) {
    const raw = slots?.[key];
    if (!raw || raw.at < (menu.requestedAt || 0)) return null;
    if (menu[requestedRevision] !== undefined && !(raw.revision > menu[requestedRevision])) return null;
    return raw;
}
function dragonSlotsReady(core, menu) {
    const slots = core.state.dragonSlots;
    return menu.slots.every(slot => slot.kind !== 'dragon' || slotReceipt(menu, slots, slot.key));
}
function refreshDragonMenu(inst, menu) {
    const slots = (inst.bot?._client ? getDragonCore(inst).state : inst._vexMenuState)?.dragonSlots;
    return { ...menu, cursor: inventoryItem(inst.bot.inventory?.selectedItem), slots: menu.slots.map(slot => {
        if (slot.kind === 'inventory') {
            const item = inst.bot.inventory?.slots[Number(slot.key.slice(10))];
            return { ...slot, loaded: true, item: inventoryItem(item) };
        }
        const raw = slotReceipt(menu, slots, slot.key);
        if (!raw) return { ...slot, item: null, loaded: false };
        try { return { ...slot, item: itemData(Buffer.from(raw.data, 'base64'), inst.bot), loaded: true }; }
        catch (_) { return { ...slot, item: null, loaded: false }; }
    }) };
}
function sendDragonEvent(bot, event, args) {
    bot._client.write('custom_payload', { channel: 'dragoncore:main', data: encodeDragonEvent(event, args) });
}
function retrieveDragonSlots(inst, menu) {
    const core = getDragonCore(inst);
    const world = inst._worldEpoch;
    menu.requestedAt = Date.now();
    menu[requestedRevision] = core.revision;
    const keys = new Set(menu.slots.filter(slot => slot.kind === 'dragon').map(slot => slot.key));
    for (const key of keys) {
        if (!core.active() || inst._worldEpoch !== world) throw Error('模组菜单连接或世界已变化');
        sendDragonEvent(inst.bot, 'DragonCore_RetrieveSlot', [key]);
    }
}
function createMenuOperation(inst) {
    const bot = inst.bot, client = bot._client, epoch = inst._epoch, world = inst._worldEpoch;
    const events = inst._dragonCore?.events;
    const deadline = Date.now() + 7400;
    const ping = Math.max(0, Math.min(1000, Number(bot.player?.ping) || 0));
    let stopped = false, cancelWait;
    const active = () => !stopped && !inst.destroyed && inst.bot === bot && bot._client === client
        && inst._epoch === epoch && inst._worldEpoch === world && !client.ended
        && (!client.state || client.state === 'play');
    const check = () => {
        if (!active()) throw Error('模组菜单操作已取消，连接或世界已变化');
    };
    const stop = () => {
        if (stopped) return;
        stopped = true;
        client.removeListener('end', stop);
        bot.removeListener?.('spawn', stop);
        events?.removeListener('closed', stop);
        events?.removeListener('reset', stop);
        cancelWait?.();
    };
    client.once('end', stop);
    bot.once?.('spawn', stop);
    events?.once('closed', stop);
    events?.once('reset', stop);
    const wait = (ms, task, timeoutMessage) => new Promise((resolve, reject) => {
        let settled = false;
        const finish = error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cancelWait = null;
            try { check(); } catch (reason) { return reject(reason); }
            if (error) reject(error);
            else resolve();
        };
        const remaining = deadline - Date.now();
        const timer = setTimeout(() => finish(timeoutMessage ? Error(timeoutMessage) : null),
            Math.max(0, Math.min(ms, remaining)));
        cancelWait = () => finish();
        task?.then(() => finish(), finish);
        if (!active()) finish();
    });
    return { active, check, stop, wait, ping };
}
async function clickDragonInventorySlot(inst, slot, mouse, operation) {
    const bot = inst.bot;
    if (bot.currentWindow || !Number.isInteger(slot) || slot < 5 || slot > 44 || ![0,1].includes(mouse)) throw new Error('背包窗口或槽位已变化');
    const client = bot._client, inventory = bot.inventory;
    const transaction = operation || createMenuOperation(inst);
    const serverSlots = new Map();
    let cursor, receivedItems;
    const resynced = new Promise(resolve => { receivedItems = resolve; });
    const capture = packet => {
        if (packet.windowId === -1 && packet.slot === -1) cursor = packet;
        else if ([0, -2].includes(packet.windowId) && Number.isInteger(packet.slot)
            && packet.slot >= 0 && packet.slot < inventory.slots.length) serverSlots.set(packet.slot, packet.item);
    };
    const captureItems = packet => {
        if (packet.windowId !== 0 || !Array.isArray(packet.items)) return;
        const length = Math.min(packet.items.length, inventory.slots.length);
        for (let index = 0; index < length; index++) serverSlots.set(index, packet.items[index]);
        receivedItems();
    };
    client.on('set_slot', capture);
    client.on('window_items', captureItems);
    bot.once?.('windowOpen', transaction.stop);
    try {
        transaction.check();
        try {
            await transaction.wait(5500, Promise.resolve(bot.clickWindow(slot, mouse, 0)), '背包操作超时，未自动重试，请刷新槽位');
        } catch (error) {
            if (transaction.active() && /reject/i.test(error.message)) {
                await transaction.wait(Math.max(800, transaction.ping + 250), resynced);
            }
            throw error;
        }
        await transaction.wait(Math.max(150, transaction.ping), resynced);
    } finally {
        client.removeListener('set_slot', capture);
        client.removeListener('window_items', captureItems);
        bot.removeListener?.('windowOpen', transaction.stop);
        const reconcile = transaction.active() && bot.inventory === inventory && !bot.currentWindow;
        if (!operation) transaction.stop();
        if (reconcile) {
            if (serverSlots.size) {
                const mf = path.dirname(require.resolve('mineflayer'));
                const Item = require(require.resolve('prismarine-item', { paths: [mf] }))(bot.registry || bot.version);
                for (const [index, item] of serverSlots) inventory.updateSlot(index, Item.fromNotch(item));
            }
            if (cursor) applyCursorPacket(bot, cursor);
        }
    }
}
module.exports = { readVexSlots, dragonMenu, refreshDragonMenu, sendDragonEvent, retrieveDragonSlots,
    inventoryItem, applyCursorPacket, clearMenuCursor, clickDragonInventorySlot, dragonSlotsReady, createMenuOperation };
