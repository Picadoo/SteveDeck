const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const { ServerEvents } = require('@mcbot/protocol');
const attachInventory = require('../src/modules/player_inventory');

const item = (name, slot) => ({ name, displayName: name, slot, count: 1 });
function fixture(context) {
    context.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 20000 });
    context.mock.method(performance, 'now', Date.now);
    const sent = [];
    const io = { to() { return this; }, emit(event, data) { sent.push({ event, data }); } };
    const inventory = Object.assign(new EventEmitter(), { slots: Array(46).fill(null) });
    const calls = [];
    const bot = Object.assign(new EventEmitter(), {
        username: 'same', entity: {}, inventory, quickBarSlot: 0,
        async equip(stack) { this.setQuickBarSlot(stack.slot - 36); },
        setQuickBarSlot(index) {
            this.quickBarSlot = index;
            calls.push(index);
            this.emit('heldItemChanged');
        },
        setControlState(key, value) { calls.push([key, value]); },
        activateItem() { calls.push('activate'); },
        deactivateItem() { calls.push('deactivate'); },
    });
    const inst = { bot, io, _worldEpoch: 1, config: { id: 'a', ownerId: 'owner' }, hasWatchers: () => true };
    attachInventory(inst);
    const cleanup = () => {
        for (const hook of inst.cleanupHooks) hook();
    };
    context.after(cleanup);
    const frames = () => sent.filter(entry => entry.event === ServerEvents.INVENTORY).map(entry => entry.data);
    const logs = () => sent.filter(entry => entry.event === 'log').map(entry => entry.data.msg);
    const tick = async ms => {
        context.mock.timers.tick(ms);
        await new Promise(resolve => setImmediate(resolve));
    };
    return { inst, bot, inventory, frames, logs, calls, tick, cleanup };
}

test('连接首帧只发给新 socket，跳过 lite 和离线，保留同名机器人 ID，不吞待广播变化', async context => {
    const { inst, bot, inventory, frames, logs, tick } = fixture(context);
    inventory.slots[9] = item('stone', 9);
    inst.syncInventory();
    inventory.slots[9].count++;
    inventory.emit('updateSlot', 9);
    const ts = require('typescript');
    const source = readFileSync(require.resolve('../src/api/handlers.ts'), 'utf8');
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const configs = [inst.config, { id: 'lite', settings: { lite: true } }, { id: 'offline' }];
    const botManager = {
        buildSnapshot: () => [], getLogHistorySnapshot: () => [], getConfigs: () => configs,
        getInstance: id => id === 'offline' ? { bot: null, syncInventory: inst.syncInventory } : inst,
    };
    const modules = {
        '@mcbot/protocol': require('@mcbot/protocol'), '../botManager': { botManager },
        './moduleHandlers': { registerModuleHandlers() {} }, './scriptHandlers': { registerScriptHandlers() {} },
    };
    const api = {};
    compileFunction(outputText, ['require', 'exports'])(name => modules[name] || {}, api);
    const direct = [];
    const socket = new EventEmitter();
    socket.on(ServerEvents.INVENTORY, data => direct.push(data));
    api.registerHandlers(inst.io, socket);
    assert.equal(direct.length, 1);
    assert.equal(direct[0].user, bot.username);
    assert.equal(direct[0]._bid, 'a');
    assert.equal(direct[0].ownerId, 'owner');
    assert.equal(direct[0].items[9].count, 2);
    assert.equal(frames().length, 1);
    assert.deepEqual(logs(), []);
    await tick(400);
    assert.deepEqual(frames()[1], direct[0]);
    assert.deepEqual(logs(), ['获得 stone ×1']);
    inst.syncInventory(true);
    assert.equal(frames().length, 3);
});

test('仅解析变化槽，合并事件，保留全量包和主手，漏事件时校验原地 NBT 修改', async context => {
    const { inst, bot, inventory, frames, tick } = fixture(context);
    let reads = 0;
    const lore = ['§a旧'];
    inventory.slots[9] = {
        ...item('gem', 9), get enchants() { reads++; return [{ name: 'fortune', lvl: 2 }]; },
        nbt: { value: { display: { value: { Lore: { value: { value: lore } } } } } },
    };
    inventory.slots[36] = item('apple', 36);
    inventory.slots[37] = item('dye', 37);
    inst.syncInventory();
    assert.equal(reads, 1);
    inventory.slots[37].metadata = 2;
    inventory.emit('updateSlot', 37);
    inventory.emit('updateSlot', 37);
    bot.setQuickBarSlot(1);
    await tick(400);
    assert.equal(reads, 1);
    assert.equal(frames().length, 2);
    assert.equal(frames()[1].items.length, 46);
    assert.equal(frames()[1].items[37].texture, 'dye_powder_green');
    assert.equal(frames()[1].items[37].held, true);
    assert.equal(frames()[1].items[36].held, false);
    assert.equal(frames()[0].items[36].held, true);
    assert.deepEqual(frames()[1].items[9].enchants, ['时运 II']);
    inventory.emit('updateSlot', 37);
    await tick(400);
    assert.equal(frames().length, 2);
    lore[0] = '§b新';
    inventory.slots[37].metadata = 4;
    inventory.slots[36].count++;
    await tick(9200);
    assert.equal(reads, 1);
    assert.equal(frames()[2].items[9].lore, '§a旧');
    assert.equal(frames()[2].items[37].texture, 'dye_powder_blue');
    assert.equal(frames()[2].items[36].count, 2);
    await tick(40000);
    assert.equal(reads, 1);
    const direct = [];
    inst.syncInventory(true, { emit: (_, frame) => direct.push(frame) });
    assert.equal(direct[0].items[9].lore, '§b新');
    assert.equal(frames().length, 3);
    await tick(10000);
    assert.equal(frames()[3].items[9].lore, '§b新');
    assert.equal(reads, 3);
});

test('46 格静止观察 10 分钟，每格每分钟只重读一次 NBT 和附魔，静止不重播', async context => {
    const { inst, inventory, frames, tick } = fixture(context);
    let nbtReads = 0, enchantReads = 0;
    const nbt = { value: { display: { value: { Lore: { value: { value: ['§a稳定'] } } } } } };
    const slots = inventory.slots;
    for (let index = 0; index < slots.length; index++) {
        slots[index] = {
            ...item('gem', index),
            get nbt() { nbtReads++; return nbt; },
            get enchants() { enchantReads++; return [{ name: 'fortune', lvl: 2 }]; },
        };
    }
    inst.syncInventory();
    assert.equal(nbtReads, 46);
    assert.equal(enchantReads, 46);
    nbtReads = enchantReads = 0;
    for (let round = 1; round <= 60; round++) {
        await tick(10000);
        const expected = Math.floor(round / 6) * slots.length;
        assert.equal(nbtReads, expected, `NBT at ${round * 10}s`);
        assert.equal(enchantReads, expected, `enchants at ${round * 10}s`);
    }
    assert.equal(nbtReads, 460);
    assert.equal(enchantReads, 460);
    assert.equal(frames().length, 1);
});

test('无人时只记物品流，切世界重建基线，清理后不再响应', async context => {
    const { inst, bot, inventory, frames, logs, tick, cleanup } = fixture(context);
    let reads = 0;
    inst.hasWatchers = () => false;
    inventory.slots[9] = { ...item('apple', 9), get enchants() { reads++; return []; } };
    inst.syncInventory();
    inventory.slots[9].count++;
    inventory.emit('updateSlot', 9);
    await tick(400);
    await tick(10000);
    assert.equal(reads, 0);
    assert.deepEqual(logs(), ['获得 apple ×1']);
    assert.equal(frames().length, 0);
    inst.hasWatchers = () => true;
    inst.syncInventory();
    assert.equal(frames().length, 1);
    bot.moveSlotItem = async () => { throw Error('rejected transaction'); };
    await assert.rejects(inst.moveSlot(9, 10), /服务器拒绝/);
    inst._worldEpoch++;
    inventory.slots[9] = null;
    bot.emit('spawn');
    await tick(600);
    assert.equal(frames().length, 2);
    assert.equal(frames()[1].items[9].name, null);
    assert.equal(logs().length, 1);
    inventory.emit('updateSlot', 9);
    cleanup();
    inst.syncInventory(true);
    await tick(20000);
    assert.equal(frames().length, 2);
    assert.equal(inventory.listenerCount('updateSlot'), 0);
    assert.equal(bot.listenerCount('heldItemChanged'), 0);
});

test('手动持物抢占延迟松手，外部换格抢占恢复，不打断新操作', async context => {
    const { inst, bot, inventory, calls, tick } = fixture(context);
    inventory.slots[37] = item('apple', 37);
    inventory.slots[38] = item('apple', 38);
    const first = inst.useSlot(37, { sneak: true });
    await tick(0);
    await tick(120);
    await first;
    await inst.holdSlot(38);
    await tick(1000);
    assert.deepEqual(calls, [['sneak', true], 1, 'activate', ['sneak', false], 2]);
    calls.length = 0;
    const second = inst.useSlot(37);
    await tick(0);
    await tick(120);
    await second;
    await tick(400);
    bot.setQuickBarSlot(0);
    await tick(200);
    assert.deepEqual(calls, [1, 'activate', 'deactivate', 0]);
});

test('装备失败释放潜行，慢连接等待期间切世界或清理不会右键', async context => {
    const { inst, bot, inventory, calls, tick, cleanup } = fixture(context);
    inventory.slots[37] = item('apple', 37);
    const equip = bot.equip;
    bot.equip = async () => { throw Error('failed'); };
    await assert.rejects(inst.useSlot(37, { sneak: true }), /failed/);
    assert.deepEqual(calls, [['sneak', true], ['sneak', false]]);
    bot.equip = equip;
    bot.player = { ping: 500 };
    const first = inst.useSlot(37);
    await tick(0);
    await tick(120);
    inst._worldEpoch++;
    await tick(380);
    await first;
    const next = inst.useSlot(37);
    await tick(0);
    cleanup();
    await next;
    assert.ok(!calls.includes('activate'));
});

test('正常消耗后恢复原快捷栏，已有潜行不松开，新动作抢占同一格的旧回调', async context => {
    const { inst, bot, inventory, calls, tick } = fixture(context);
    bot.getControlState = () => true;
    inventory.slots[36] = item('stone', 36);
    inventory.slots[37] = item('apple', 37);
    const start = async () => {
        const using = inst.useSlot(37, { sneak: true });
        await tick(0);
        await tick(120);
        await using;
    };
    await start();
    await tick(400);
    inventory.slots[37] = null;
    bot.emit('heldItemChanged');
    await tick(200);
    assert.deepEqual(calls, [1, 'activate', 'deactivate', 0]);
    calls.length = 0;
    inventory.slots[37] = item('apple', 37);
    await start();
    await start();
    await tick(400);
    await tick(200);
    assert.deepEqual(calls, [1, 'activate', 1, 'activate', 'deactivate']);
});

test('放置回执丢失不补发空中右键，切世界后首帧不吞全员同步', async context => {
    const { inst, bot, inventory, calls, frames, tick } = fixture(context);
    const position = { offset: () => position };
    bot.entity = { position, yaw: 0 };
    bot.blockAt = () => ({ position, boundingBox: 'block' });
    bot.lookAt = async () => {};
    bot.placeBlock = () => { calls.push('place'); return new Promise(() => {}); };
    inventory.items = () => inventory.slots.filter(Boolean);
    inventory.slots[37] = item('armor_stand', 37);
    const using = inst.useSlot(37);
    await tick(0);
    await tick(120);
    await tick(800);
    await tick(150);
    await using;
    assert.deepEqual(calls, [1, 'place']);
    inst._worldEpoch++;
    inventory.slots[37] = item('stone', 37);
    bot.emit('spawn');
    const direct = [];
    const before = frames().length;
    inst.syncInventory(true, { emit: (_, frame) => direct.push(frame) });
    assert.equal(direct[0].items[37].name, 'stone');
    assert.equal(frames().length, before);
    await tick(400);
    assert.deepEqual(frames()[before], direct[0]);
    assert.deepEqual(calls, [1, 'place']);
});
