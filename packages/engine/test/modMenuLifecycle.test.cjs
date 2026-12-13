const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { compileFunction } = require('node:vm');
const { gzipSync } = require('node:zlib');
const { attachDragonCore, getDragonCore } = require('../src/modules/dragoncore/runtime');
const { pressMenuKey } = require('../src/modules/mod_menu_key');
const { clickDragonInventorySlot } = require('../src/modules/mod_menu_items');
const observerFile = require.resolve('../src/modules/vex_menu_observer.js');

function number(value) {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32BE(value);
    return bytes;
}
function text(value) {
    return Buffer.concat([number(Buffer.byteLength(value)), Buffer.from(value)]);
}
function send(client, opcode, parts, complete = 1) {
    const data = gzipSync(Buffer.concat([number(opcode), number(complete), ...parts]));
    client.emit('custom_payload', { channel: 'dragoncore:main', data });
}
const config = (client, body = 'gem_slot:\n  identifier: gem') => send(client, 2, [text('Gui/demo.yml'), text(body)]);
const open = client => send(client, 100, [text('demo'), text('opengui')]);
const slot = (client, key = 'gem') => send(client, 16, [text(key), Buffer.from([255, 255])]);
const vex = (client, data) => client.emit('custom_payload', { channel: 'VexView', data: gzipSync(JSON.stringify(data)) });
const turn = () => new Promise(resolve => setImmediate(resolve));
function isolatedObserver(snapshots) {
    const localRequire = createRequire(observerFile);
    const modules = {
        '../config/paths': { dataPath: name => path.resolve('mock-data', name) },
        '../storage': { queueObservation: async (name, state) => {
            snapshots.push({ name, state: structuredClone(state) });
            return true;
        } },
    };
    const observer = { exports: {} };
    compileFunction(readFileSync(observerFile, 'utf8'), ['require', 'module'])(key => modules[key] || localRequire(key), observer);
    return observer.exports.attachVexMenuObserver;
}
function connection() {
    const sent = [];
    const client = Object.assign(new EventEmitter(), { state: 'play', sent, write(type, data) { sent.push({ type, ...data }); } });
    const inventory = { slots: Array(46).fill(null), updateSlot(index, item) { this.slots[index] = item; } };
    const bot = Object.assign(new EventEmitter(), { _client: client, entity: {}, version: '1.12.2', inventory });
    return { client, bot };
}
function fixture(context, login = false) {
    context.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 });
    const adapter = require.resolve('../src/adapters/index.js');
    const saved = require.cache[adapter];
    const profile = { keys: ['T'], vexVersion: '2.6', registration: { keys: ['G'], channels: ['VexView'], delayMs: 100 } };
    require.cache[adapter] = { loaded: true, exports: { getServerAdapter: () => ({ dragonCore: profile }) } };
    const { client, bot } = connection();
    if (login) {
        client.ended = true;
        bot.entity = null;
    }
    const inst = { bot, config: { id: 'test', username: 'test' }, uiLog() {}, _epoch: 1, _worldEpoch: 0 };
    const core = attachDragonCore(inst, client);
    client.ended = false;
    const cleanup = () => {
        for (const hook of inst.cleanupHooks) hook();
    };
    context.after(() => {
        cleanup();
        if (saved) require.cache[adapter] = saved;
        else delete require.cache[adapter];
    });
    const tick = async ms => {
        context.mock.timers.tick(ms);
        await turn();
    };
    return { inst, client, core, bot, tick, cleanup };
}

test('初登保留登录期配置，后续 spawn 清空界面、槽位、绑定和未完成分片，保留同一接收器', async context => {
    const { inst, bot, client, core } = fixture(context, true);
    bot.on('spawn', () => { inst._worldEpoch++; });
    config(client);
    bot.entity = {};
    bot.emit('spawn');
    assert.match(core.config('Gui/demo.yml').text, /gem/);
    await turn();
    open(client);
    slot(client);
    send(client, 14, [number(1), text('R')]);
    send(client, 2, [text('Gui/past.yml'), text('past')], 0);
    core.pressKey('R');
    inst._menuChannelsRegistered = inst._vexVersionSent = true;
    const waiting = core.waitForGui({ name: 'next' });
    bot.emit('spawn');
    await assert.rejects(waiting, /取消/);
    assert.equal(core.inspect().currentGui, null);
    assert.equal(core.inspect().lastGui, null);
    assert.deepEqual(core.inspect().keys, []);
    assert.deepEqual(core.inspect().configs, []);
    assert.deepEqual(core.inspect().slotKeys, []);
    assert.equal(inst._menuChannelsRegistered, false);
    assert.equal(inst._vexVersionSent, false);
    send(client, 2, []);
    assert.throws(() => core.config('Gui/past.yml'), /尚未收到/);
    assert.throws(() => core.pressKey('R'), /未配置/);
    core.pressKey('T');
    assert.equal(client.sent.filter(packet => packet.channel === 'REGISTER').length, 2);
    assert.equal(getDragonCore(inst), core);
    assert.equal(client.listenerCount('custom_payload'), 1);
});

test('不轮询普通 GUI 等待，清理钩子立即取消按键与等待，迟到 end 幂等', async context => {
    const { inst, bot, client, core, cleanup } = fixture(context);
    const poll = context.mock.method(global, 'setInterval');
    const waiting = core.waitForGui({ name: 'missing' });
    const action = pressMenuKey(inst, 'dragoncore', 'T');
    assert.equal(poll.mock.callCount(), 0);
    await assert.rejects(pressMenuKey(inst, 'dragoncore', 'T'), /正在进行/);
    cleanup();
    await Promise.all([assert.rejects(waiting, /取消/), assert.rejects(action, /取消/)]);
    assert.equal(client.listenerCount('custom_payload'), 0);
    assert.equal(client.listenerCount('set_slot'), 0);
    assert.equal(client.listenerCount('end'), 0);
    assert.equal(bot.listenerCount('messagestr'), 0);
    assert.equal(bot.listenerCount('windowOpen'), 0);
    assert.equal(bot.listenerCount('spawn'), 0);
    assert.equal(core.events.eventNames().length, 0);
    assert.equal(inst._dragonCore, null);
    assert.throws(() => getDragonCore(inst), /连接/);
    client.emit('end');
    assert.equal(core.inspect().connected, false);
});

test('同毫秒旧槽位不算回执，慢回包按事件完成，切世界后旧 token 失效', async context => {
    const { inst, bot, client, tick } = fixture(context);
    bot.player = { ping: 700 };
    config(client);
    slot(client);
    const action = pressMenuKey(inst, 'dragoncore', 'T');
    open(client);
    let settled = false;
    action.then(() => { settled = true; });
    await tick(4300);
    assert.equal(settled, false);
    slot(client);
    const { menu } = await action;
    assert.equal(menu.slots[0].loaded, true);
    assert.equal(menu.slots[0].item, null);
    assert.equal(client.sent.length, 3);
    const refresh = pressMenuKey(inst, 'dragoncore', 'T', { token: menu.token, refresh: true });
    await tick(5500);
    const refreshed = (await refresh).menu;
    assert.equal(refreshed.slots[0].loaded, false);
    assert.notEqual(refreshed.token, menu.token);
    inst._worldEpoch++;
    await assert.rejects(pressMenuKey(inst, 'dragoncore', 'T', { token: refreshed.token, refresh: true }), /过期/);
    assert.equal(client.sent.length, 4);
});

test('多槽位乱序及重复回包期间不反复解析背包，全部到齐才生成物品快照', async context => {
    const { inst, bot, client, tick } = fixture(context);
    let reads = 0;
    bot.inventory.slots[9] = {
        name: 'stone', type: 1, count: 2,
        get metadata() { reads++; return 0; },
    };
    config(client, 'a_slot:\n  identifier: a\nb_slot:\n  identifier: b\nbag_slot:\n  identifier: container_9');
    const action = pressMenuKey(inst, 'dragoncore', 'T');
    open(client);
    slot(client, 'b');
    slot(client, 'b');
    for (let round = 0; round < 20; round++) await tick(100);
    assert.equal(reads, 0);
    slot(client, 'a');
    const { menu } = await action;
    assert.equal(menu.slots.every(entry => entry.loaded), true);
    assert.equal(menu.slots[2].item.count, 2);
    assert.equal(reads, 1);
});

test('拒绝交易后旧 token 仅可刷新，刷新不会再次提交点击', async context => {
    const { inst, bot, client } = fixture(context);
    config(client, 'bag_slot:\n  identifier: container_9');
    const action = pressMenuKey(inst, 'dragoncore', 'T');
    open(client);
    const { menu } = await action;
    let clicks = 0;
    bot.clickWindow = async () => {
        clicks++;
        client.emit('window_items', { windowId: 0, items: Array(46).fill({ blockId: -1 }) });
        throw Error('Server rejected transaction');
    };
    const selection = { token: menu.token, slotKey: 'container_9', mouse: 0 };
    const click = () => pressMenuKey(inst, 'dragoncore', 'T', selection);
    await assert.rejects(click(), /rejected/);
    await assert.rejects(click(), /请先刷新/);
    await assert.rejects(pressMenuKey(inst, 'dragoncore', 'T', { ...selection, refresh: true }), /同时提交/);
    const refreshed = await pressMenuKey(inst, 'dragoncore', 'T', { token: menu.token, refresh: true });
    assert.notEqual(refreshed.menu.token, menu.token);
    await assert.rejects(click(), /过期/);
    assert.equal(clicks, 1);
});

test('注册等待跨世界取消，旧连接迟到结束不会覆盖新连接的观察器或注册标记', async context => {
    const { inst, bot, client, core, tick } = fixture(context);
    const attachVexMenuObserver = isolatedObserver([]);
    attachVexMenuObserver(inst, client);
    const action = pressMenuKey(inst, 'vexview', 'G');
    assert.equal(client.sent[0].channel, 'REGISTER');
    inst._worldEpoch++;
    bot.emit('spawn');
    await assert.rejects(action, /取消/);
    await tick(1000);
    assert.equal(client.sent.length, 1);
    config(client);
    const next = connection();
    inst.bot = next.bot;
    inst._epoch++;
    attachVexMenuObserver(inst, next.client);
    const current = getDragonCore(inst);
    assert.notEqual(current, core);
    assert.deepEqual(current.inspect().configs, []);
    assert.equal(client.listenerCount('custom_payload'), 0);
    config(next.client, 'new');
    inst._menuChannelsRegistered = inst._vexVersionSent = true;
    client.emit('end');
    open(client);
    assert.equal(inst._dragonCore, current);
    assert.equal(inst._vexMenuState, current.state);
    assert.equal(inst._menuChannelsRegistered, true);
    assert.equal(inst._vexVersionSent, true);
    assert.equal(current.config('Gui/demo.yml').text, 'new');
    assert.equal(current.inspect().currentGui, null);
});

test('切世界清理同一模组光标，其他来源已接管的光标保持不变', async context => {
    const { inst, bot, client } = fixture(context);
    config(client, 'item_slot:\n  identifier: container_9');
    const action = pressMenuKey(inst, 'dragoncore', 'T');
    open(client);
    await action;
    const cursor = { windowId: -1, slot: -1, item: { blockId: 1, itemCount: 2, itemDamage: 0, nbtData: null } };
    client.emit('set_slot', cursor);
    assert.equal(bot.inventory.selectedItem.count, 2);
    inst._worldEpoch++;
    bot.emit('spawn');
    assert.equal(bot.inventory.selectedItem, null);
    client.emit('set_slot', cursor);
    const replacement = { name: 'new' };
    bot.inventory.selectedItem = replacement;
    inst._worldEpoch++;
    bot.emit('spawn');
    assert.equal(bot.inventory.selectedItem, replacement);
});

test('弱网拒绝只点击一次，等待完整纠正包，忽略越界槽', async context => {
    const { inst, bot, client, tick } = fixture(context);
    let clicks = 0;
    bot.player = { ping: 950 };
    bot.clickWindow = async () => { clicks++; throw Error('Server rejected transaction'); };
    const rejected = assert.rejects(clickDragonInventorySlot(inst, 9, 0), /rejected transaction/);
    await turn();
    await tick(900);
    const items = Array(48).fill({ blockId: -1 });
    items[9] = { blockId: 1, itemCount: 4, itemDamage: 0, nbtData: null };
    client.emit('window_items', { windowId: 0, items });
    await rejected;
    assert.equal(bot.inventory.slots.length, 46);
    assert.equal(bot.inventory.slots[9].count, 4);
    assert.equal(clicks, 1);
    assert.equal(client.listenerCount('window_items'), 0);
    assert.equal(client.listenerCount('set_slot'), 0);
});

test('交易卡住有时限，切世界后旧交易不能把旧光标和槽位写回新背包', async context => {
    const { inst, bot, client, tick } = fixture(context);
    bot.clickWindow = () => new Promise(() => {});
    const timeout = assert.rejects(clickDragonInventorySlot(inst, 9, 0), /超时/);
    await tick(5500);
    await timeout;
    const interrupted = clickDragonInventorySlot(inst, 9, 0);
    const item = { blockId: 1, itemCount: 4, itemDamage: 0, nbtData: null };
    client.emit('set_slot', { windowId: 0, slot: 9, item });
    client.emit('set_slot', { windowId: -1, slot: -1, item });
    inst._worldEpoch++;
    bot.emit('spawn');
    await assert.rejects(interrupted, /取消/);
    assert.equal(bot.inventory.slots[9], null);
    assert.equal(bot.inventory.selectedItem, undefined);
    assert.equal(client.listenerCount('window_items'), 0);
    assert.equal(client.listenerCount('set_slot'), 0);
});

test('Vex 观察和菜单共享一次解析，严格保留两类尺寸限额，切世界或更换数据后失效', context => {
    const { inst, client, core } = fixture(context);
    const snapshots = [];
    isolatedObserver(snapshots)(inst, client);
    const data = { packet_type: 'gui', packet_data: 'sample' };
    const packet = { channel: 'VexView', data: gzipSync(JSON.stringify(data)) };
    const parse = context.mock.method(JSON, 'parse');
    client.emit('custom_payload', packet);
    const read = core.decodeVexPacket(packet);
    assert.deepEqual(read, data);
    assert.equal(core.decodeVexPacket(packet), read);
    assert.equal(parse.mock.callCount(), 1);
    parse.mock.restore();
    inst._worldEpoch++;
    assert.notEqual(core.decodeVexPacket(packet), read);
    packet.data = gzipSync(JSON.stringify({ packet_type: 'close' }));
    assert.equal(core.decodeVexPacket(packet).packet_type, 'close');
    const big = { channel: 'VexView', data: gzipSync(JSON.stringify({ packet_data: 'x'.repeat(262144) })) };
    assert.throws(() => core.decodeVexPacket(big));
    assert.equal(core.decodeVexPacket(big, true).packet_data.length, 262144);
    assert.throws(() => core.decodeVexPacket(big), /too large/);
    assert.throws(() => core.decodeVexPacket({ ...big, data: gzipSync(Buffer.alloc(524289)) }, true));
    assert.equal(core.decodeVexPacket({ channel: 'other' }), null);
    client.emit('end');
    assert.equal(core.decodeVexPacket(packet), null);
});

test('Vex 合并观察快照，完整路径入队，收尾只写一次并保留清理前数据', async context => {
    const { inst, client, tick, cleanup } = fixture(context);
    const snapshots = [];
    const attachVexMenuObserver = isolatedObserver(snapshots);
    attachVexMenuObserver(inst, client);
    attachVexMenuObserver(inst, client);
    assert.equal(client.listenerCount('custom_payload'), 2);
    vex(client, { packet_type: 'scorebroad' });
    vex(client, { packet_type: 'hud', packet_data: 'dl.ms.valuestatushud.food' });
    await tick(300);
    assert.equal(snapshots.length, 0);
    vex(client, { packet_type: 'ver', packet_sub_type: 'get' });
    config(client);
    await tick(300);
    assert.equal(client.sent.length, 1);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].name, path.resolve('mock-data', 'vex-menu-test.json'));
    assert.equal(snapshots[0].state.packets.length, 2);
    slot(client);
    cleanup();
    client.emit('end');
    await tick(900);
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0].state.packets.length, 2);
    assert.equal(snapshots[1].state.packets.length, 3);
    assert.ok(snapshots[1].state.dragonSlots.gem);
    assert.equal(inst._vexMenuState, null);
    assert.equal(client.listenerCount('custom_payload'), 0);
});
