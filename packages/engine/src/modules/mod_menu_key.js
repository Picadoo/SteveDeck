// 按本地 DragonCore 2.4.71 / VexView 2.6 客户端的按键上报格式发送 G / T。
// 仅触发服务端原有绑定，窗口继续由 window_gui 接收，不执行服务端下发的脚本。
const { gzipSync, gunzipSync } = require('zlib');
const { randomUUID } = require('crypto');
const { getDragonCore } = require('./dragoncore/runtime');
const { getProfile, keyName } = require('./dragoncore/profiles');
const { readVexSlots, dragonMenu, refreshDragonMenu, sendDragonEvent, retrieveDragonSlots,
    inventoryItem, applyCursorPacket, clearMenuCursor, clickDragonInventorySlot,
    dragonSlotsReady, createMenuOperation } = require('./mod_menu_items');
const pending = new WeakMap();
const sessions = new WeakMap();
const watchedClients = new WeakSet();
// 文字已从该服客户端贴图逐项核对，不能根据文件名猜动作。
const plain = text => String(text || '').replace(/§./g, '').trim();
function parseMenu(raw, bot, profile = {}) {
    const TEXTURE_LABELS = profile.textureLabels || {};
    const value = JSON.parse(raw), base = String(value.base || '');
    if (!base || base.length > 262144) return null;
    const entries = base.split('<#>'), buttons = [], texts = [];
    const baseTexture = entries[0].split('<&>')[0];
    for (const entry of entries) {
        if (!entry.startsWith('[txt]')) continue;
        const f = entry.slice(5).split('<&>');
        texts.push({ x: Number(f[0]), y: Number(f[1]), text: plain(f.slice(3).join(' ')).slice(0, 2000) });
    }
    for (const entry of entries) {
        if (!entry.startsWith('[but]') || buttons.length >= 128) continue;
        const f = entry.slice(5).split('<&>'), id = Number(f[6]), texture = f[5] || '';
        if (!Number.isInteger(id) || id < 0 || id > 100000 || buttons.some(b => b.id === id)) continue;
        let label = plain(f[0]) || (Object.hasOwn(TEXTURE_LABELS, texture) ? TEXTURE_LABELS[texture] : '') || '';
        if (!label) label = texts.filter(t => t.x >= Number(f[1]) && t.x < Number(f[1]) + Number(f[3])
            && t.y >= Number(f[2]) && t.y < Number(f[2]) + Number(f[4])).map(t => t.text).join(' ');
        buttons.push({ id, label: label.slice(0, 120) || `未识别按钮 ${id}`, texture, supported: !!label });
    }
    return { provider: 'vexview', title: profile.menuTitles?.[baseTexture] || '服务器功能面板',
        token: randomUUID(), buttons, texts: texts.map(t => t.text).filter(Boolean), baseTexture,
        slots: readVexSlots(entries, bot),
        hasInput: entries.some(e => /^\[(?:slot|textf|textfield|input|check)/i.test(e)) };
}
async function pressMenuKey(inst, provider = 'vexview', key = 'G', selection = null) {
    const bot = inst.bot;
    if (!bot?.entity || !bot._client) throw new Error('机器人未在线');
    const client = bot._client;
    if (pending.get(bot)?.active()) throw Error('菜单操作正在进行');
    const customAction = !selection && require('../adapters').getServerAdapter(inst.config)?.menuAction?.(key);
    if (customAction) {
        const operation = createMenuOperation(inst);
        pending.set(bot, operation);
        try {
            operation.check();
            const result = await customAction(inst);
            operation.check();
            return result;
        } finally {
            operation.stop();
            if (pending.get(bot) === operation) pending.delete(bot);
        }
    }
    // 兼容已运行引擎只传 provider 的调用方式。
    if (provider === 'vexview:T') { provider = 'vexview'; key = 'T'; }
    const profile = getProfile(inst.config);
    if (!profile) throw Error('此服务器未启用模组界面适配');
    const openSubmenu = String(key).toUpperCase() === profile.submenu?.alias;
    key = openSubmenu ? profile.submenu.key : keyName(key);
    provider = profile.forcedKeyProviders?.[key] || provider;
    const keyCode = { G: 34, T: 20, V: 47 }[key];
    if (provider === 'vexview' && (!profile.vexVersion || !keyCode)) throw Error('此服务器未配置 VexView 按键协议');
    if (bot.version !== '1.12.2') throw new Error('当前模组菜单键仅适配 1.12.2');
    if (!['vexview', 'dragoncore'].includes(provider)) throw new Error('未知模组按键协议');
    const core = getDragonCore(inst);
    if (!core.active() || client.state !== 'play') throw Error('机器人未在线');
    if (bot.currentWindow) throw new Error('已有箱子界面打开，请先关闭');
    if (!selection && bot.inventory?.selectedItem) throw new Error('鼠标上还有物品，请先放回当前槽位或背包，再切换菜单');
    if (!watchedClients.has(client)) {
        watchedClients.add(client);
        const clearSession = () => {
            if (sessions.get(bot)?.client === client) sessions.delete(bot);
        };
        const clearWorld = () => {
            clearSession();
            clearMenuCursor(bot, client);
        };
        const invalidate = p => {
            if (p?.channel !== 'VexView' || !sessions.has(bot) || !core.active()) return;
            try {
                const packet = JSON.parse(gunzipSync(p.data, { maxOutputLength: 262144 }).toString('utf8'));
                if (packet.packet_type === 'gui' || packet.packet_type === 'close') clearSession();
            } catch (_) { /* 未识别数据不执行 */ }
        };
        core.events.on('gui', clearSession);
        core.events.on('reset', clearWorld);
        client.on('custom_payload', invalidate);
        const onCursor = packet => {
            if (!core.active() || packet?.windowId !== -1 || packet.slot !== -1) return;
            core.checkWorld();
            try { applyCursorPacket(bot, packet); } catch {}
        };
        client.on('set_slot', onCursor);
        bot.on('windowOpen', clearSession);
        core.events.once('closed', () => {
            watchedClients.delete(client);
            client.removeListener('custom_payload', invalidate);
            client.removeListener('set_slot', onCursor);
            bot.removeListener('windowOpen', clearSession);
            clearWorld();
        });
    }
    let selectedButton = null, selectedSlot = null, previousMenu = null;
    if (selection) {
        const session = sessions.get(bot);
        if (!session || session.client !== client || session.world !== inst._worldEpoch
            || Date.now() - session.at > 300000 || selection.token !== session.menu.token)
            throw new Error('菜单已变化或过期，请重新打开模组菜单');
        previousMenu = session.menu;
        if (session.needsRefresh && !selection.refresh) throw new Error('上次操作未确认，请先刷新槽位，不要重复点击');
        if (selection.refresh && (selection.slotKey !== undefined || selection.buttonId !== undefined))
            throw Error('刷新不能同时提交点击');
        if (selection.slotKey !== undefined) {
            if (![0, 1].includes(selection.mouse)) throw new Error('仅支持左键和右键');
            selectedSlot = session.menu.slots?.find(s => s.key === selection.slotKey && s.clickable && s.loaded);
            if (!selectedSlot || (selectedSlot.kind === 'vex' && !selectedSlot.item)) throw new Error('槽位已变化或尚未读取');
            if (session.menu.provider === 'dragoncore') {
                const live = refreshDragonMenu(inst,session.menu).slots.find(s=>s.key===selectedSlot.key);
                if (!live?.loaded || live.item?.fingerprint !== selectedSlot.item?.fingerprint
                    || inventoryItem(bot.inventory?.selectedItem)?.fingerprint !== session.menu.cursor?.fingerprint)
                    throw new Error('物品或鼠标内容已变化，请先刷新槽位');
            }
        } else if (!selection.refresh) {
            selectedButton = session.menu.buttons.find(b => b.id === selection.buttonId && b.supported);
            if (!selectedButton) throw new Error('当前菜单没有这个已识别按钮');
        }
        if (session.menu.hasInput) throw new Error('该面板包含尚未适配的输入或物品槽，请在游戏客户端操作');
    }
    const operation = createMenuOperation(inst);
    pending.set(bot, operation);
    sessions.delete(bot); // 一个快照只允许一次点击，防重复提交或跨页面误点。
    const responses = [];
    const feedback = [];
    const pendingMenu = selectedSlot || selection?.refresh ? { ...previousMenu, token: randomUUID() } : null;
    let guiParts = '', menu = pendingMenu;
    let notifyPanel;
    const waitForPanel = async ms => {
        const ready = () => bot.currentWindow || menu?.provider === 'vexview'
            || (menu?.provider === 'dragoncore' && dragonSlotsReady(core, menu));
        operation.check();
        if (ready()) return;
        const response = new Promise(resolve => {
            notifyPanel = () => { if (operation.active() && ready()) resolve(); };
        });
        bot.on('windowOpen', notifyPanel);
        try { await operation.wait(ms, response); }
        finally {
            bot.removeListener('windowOpen', notifyPanel);
            notifyPanel = null;
        }
    };
    const onMessage = text => {
        if (!operation.active()) return;
        const t = plain(text);
        if (feedback.length < 8 && t && !/公告|火焰鱼讯|获得了物品|恢复满血/.test(t)) feedback.push(t.slice(0, 500));
    };
    const onPayload = p => {
        if (!operation.active() || !['VexView', 'dragoncore:main'].includes(p?.channel)) return;
        let summary = { channel: p.channel, bytes: p.data?.length || 0 };
        if (p.channel === 'dragoncore:main') {
            try {
                const data = core.decodePacket(p);
                if (data?.gui?.action === 'opengui') {
                    menu = null;
                    menu = { ...dragonMenu(inst, data.gui.name, false), token: randomUUID() };
                    retrieveDragonSlots(inst, menu);
                }
                if (data?.gui?.action === 'closegui') menu = null;
                if (data?.gui || data?.slot) notifyPanel?.();
            } catch (err) { if (feedback.length < 8) feedback.push(`龙核心面板读取失败：${err.message}`); }
        }
        if (p.channel === 'VexView') {
            try {
                const data = JSON.parse(gunzipSync(p.data, { maxOutputLength: 262144 }).toString('utf8'));
                if (data.packet_type === 'gui') {
                    const part = String(data.packet_data || '');
                    menu = null;
                    if (data.packet_sub_type === 'start') guiParts = '';
                    if (guiParts === null || guiParts.length + part.length > 262144) { guiParts = null; return; }
                    if (['start', 'continue', 'end'].includes(data.packet_sub_type)) guiParts += part;
                    if (data.packet_sub_type === 'end') {
                        menu = parseMenu(guiParts, bot, profile); guiParts = '';
                        if (menu?.title === '服务器功能面板') menu.title = selectedButton?.label || previousMenu?.title || menu.title;
                        notifyPanel?.();
                    }
                }
                if (data.packet_type === 'close') { menu = null; guiParts = ''; }
                summary = { ...summary, type: data.packet_type, subtype: data.packet_sub_type,
                    data: typeof data.packet_data === 'string' ? data.packet_data.slice(0, 131072) : undefined };
            } catch (_) { /* 不把未知负载当脚本执行 */ }
        }
        if (summary.type === 'hud') return; // 排除持续刷新的血量 HUD，保留实际界面负载。
        if (responses.length < 40) responses.push(summary);
    };
    client.on('custom_payload', onPayload);
    bot.on('messagestr', onMessage);
    const sendButton = button => {
        operation.check();
        const body = { packet_type: 'button', packet_sub_type: String(button.id), packet_data: 'null' };
        client.write('custom_payload', { channel: 'VexView', data: gzipSync(Buffer.from(JSON.stringify(body), 'utf8')) });
        inst.uiLog(`[模组菜单键] 点击“${button.label}”，按钮 ${button.id}`);
    };
    const sendVV = down => {
        operation.check();
        const body = { packet_type: 'key_press', packet_sub_type: 'null', packet_data: `KeyBoardPress:${keyCode}:${down ? 1 : 0}:NOGUI` };
        client.write('custom_payload', { channel: 'VexView', data: gzipSync(Buffer.from(JSON.stringify(body), 'utf8')) });
    };
    try {
        if (!selection && profile.registration?.keys.includes(key) && !inst._menuChannelsRegistered) {
            client.write('custom_payload', { channel: 'REGISTER', data: Buffer.from(profile.registration.channels.join('\0'), 'utf8') });
            operation.check();
            inst._menuChannelsRegistered = true;
            await operation.wait(profile.registration.delayMs || 0);
            operation.check();
        }
        if (provider === 'vexview' && !inst._vexVersionSent) {
            const body = { packet_type: 'ver', packet_data: profile.vexVersion, packet_sub_type: '854:480' };
            client.write('custom_payload', { channel: 'VexView', data: gzipSync(Buffer.from(JSON.stringify(body), 'utf8')) });
            operation.check();
            inst._vexVersionSent = true;
            await operation.wait(800);
            operation.check();
        }
        if (bot.currentWindow || (!selection && bot.inventory?.selectedItem)) throw Error('窗口或鼠标内容已变化，未发送按键');
        if (selection?.refresh) {
            if (menu.provider === 'dragoncore') retrieveDragonSlots(inst, menu);
        } else if (selectedSlot) {
            if (selectedSlot.kind === 'dragon') {
                sendDragonEvent(bot, 'DragonCore_ClickSlot', [selectedSlot.key, String(selection.mouse)]);
                operation.check();
                if (menu === pendingMenu) retrieveDragonSlots(inst, menu);
            } else if (selectedSlot.kind === 'inventory') {
                await clickDragonInventorySlot(inst, Number(selectedSlot.key.slice(10)), selection.mouse, operation);
                operation.check();
                if (menu === pendingMenu) retrieveDragonSlots(inst, menu);
            } else {
                const body = { packet_type: 'slot_click', packet_sub_type: 'null',
                    packet_data: `VexSlotClick:${selection.mouse === 1 ? 'RIGHT_CLICK' : 'LEFT_CLICK'}:${selectedSlot.key}` };
                menu = null;
                client.write('custom_payload', { channel: 'VexView', data: gzipSync(Buffer.from(JSON.stringify(body))) });
            }
            inst.uiLog(`[模组菜单键] ${selection.mouse === 1 ? '右键' : '左键'}“${selectedSlot.item?.name || selectedSlot.label}”，槽位 ${selectedSlot.key}`);
        } else if (selectedButton) {
            sendButton(selectedButton);
        } else if (provider === 'vexview') {
            try { sendVV(true); await operation.wait(100); }
            finally { if (operation.active()) sendVV(false); }
        } else {
            // discriminator 64, int32 opcode 5, VarInt UTF-8 G, int32 held count 1, G。
            core.pressKey(key);
        }
        operation.check();
        if (!selection) inst.uiLog(`[模组菜单键] 已发送 ${provider} ${key}，等待服务器界面响应`);
        await waitForPanel(4000 + operation.ping * 2);
        operation.check();
        if (openSubmenu) {
            const button = menu?.buttons.find(b => b.supported && b.label === profile.submenu.label);
            if (!button || !menu.baseTexture.includes(profile.submenu.texture)) throw new Error('当前面板没有已确认的快捷按钮，未发送点击');
            menu = null;
            sendButton(button);
            await waitForPanel(2000 + operation.ping);
            operation.check();
        }
        const window = bot.currentWindow;
        if (menu?.provider === 'dragoncore') menu = refreshDragonMenu(inst, menu);
        if (menu && !window) sessions.set(bot, { menu, at: Date.now(), client, world: inst._worldEpoch });
        inst.uiLog(window ? `[模组菜单键] 已收到箱子窗口，id=${window.id}` : menu ? `[模组菜单键] 已收到面板，${menu.buttons.length} 个按钮` : '[模组菜单键] 尚未收到菜单窗口，请查看服务器消息');
        return { sent: true, provider, key, clickedSubmenu: openSubmenu, menu, opened: !!window,
            clicked: selectedButton?.label, feedback,
            window: window ? { id: window.id, title: window.title, slots: window.slots.length } : null, responses };
    } catch(err) {
        if (operation.active() && !bot.currentWindow && pendingMenu && menu === pendingMenu)
            sessions.set(bot, { menu: previousMenu, at: Date.now(), client, world: inst._worldEpoch, needsRefresh: true });
        throw err;
    } finally {
        operation.stop();
        client.removeListener('custom_payload', onPayload);
        bot.removeListener('messagestr', onMessage);
        if (pending.get(bot) === operation) pending.delete(bot);
    }
}
function pressDragonKey(inst, key) {
    if (pending.get(inst.bot)?.active()) throw Error('菜单操作正在进行');
    return getDragonCore(inst).pressKey(key);
}
module.exports = { pressMenuKey, parseMenu, pressDragonKey };
