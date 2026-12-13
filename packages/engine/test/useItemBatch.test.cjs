const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: flush } = require('node:timers/promises');
const installScript = require('../src/modules/script_engine');
const installWindow = require('../src/modules/window_gui');
const BotInstance = require('../src/BotInstance');
const { customName } = require('../src/utils/items');

const item = (label, count = 1) => ({
    name: 'paper', displayName: 'Paper', count,
    nbt: { value: { display: { value: { Name: { value: JSON.stringify({ text: `§a${label}` }) } } } } },
});
const batch = { items: ['外盒', '内盒'], buttons: ['确认', '领取'] };
const step = { do: 'use_item', batch, retry: 3 };

function fixture(context, stacks = [item('外盒', 2)]) {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    const uses = [];
    const clicks = [];
    const logs = [];
    const closed = [];
    const opened = [];
    const io = { to() { return io; }, emit() {} };
    const bot = Object.assign(new EventEmitter(), {
        username: 'test', _client: new EventEmitter(), entity: {}, health: 20, currentWindow: null,
        inventory: { items: () => stacks.filter(stack => stack.count > 0), emptySlotCount: () => 8 },
        equip: async stack => { bot.heldItem = stack; },
        activateItem() {
            uses.push(customName(bot.heldItem));
            bot.onUse?.(bot.heldItem);
        },
        async clickWindow(slot) {
            clicks.push(slot);
            await bot.onClick?.(bot.currentWindow, slot);
        },
        closeWindow(win) {
            assert.equal(win, bot.currentWindow);
            closed.push(win);
            bot.currentWindow = null;
            bot.emit('windowClose', win);
        },
    });
    const inst = Object.assign(Object.create(BotInstance.prototype), {
        bot, io, _epoch: 1, _worldEpoch: 1, cleanupHooks: [], bodyBusy: 0,
        uiLog: message => logs.push(message), config: { settings: {} },
    });
    installScript(inst);
    installWindow(inst);
    context.after(() => { for (const dispose of inst.cleanupHooks) dispose(); });
    const open = (buttons, contents = stacks) => {
        const win = Object.assign(new EventEmitter(), {
            id: 7, title: '测试', inventoryStart: buttons.length,
            slots: [...buttons, item('领取')], items: () => contents.filter(stack => stack.count > 0),
        });
        bot.currentWindow = win;
        bot.emit('windowOpen', win);
        opened.push(inst.getWindow().automated);
        return win;
    };
    const start = (action = step, loop = false) => {
        const result = inst.runSteps([action, { do: 'set_var', name: 'next', value: 1 }], '测试', { loop });
        assert.equal(result.success, true);
    };
    const tick = async (duration = 30000) => {
        await flush();
        for (let elapsed = 0; elapsed < duration && inst._runningScript; elapsed += 150) {
            context.mock.timers.tick(150);
            await flush();
        }
    };
    const done = (error) => {
        assert.equal(inst._runningScript, null);
        assert.equal(bot.listenerCount('windowOpen'), 1);
        assert.equal(bot._client.listenerCount('window_items'), 0);
        const snapshot = inst.getScriptRuntimeSnapshot();
        if (error) {
            assert.match(snapshot.error?.message || '', error);
            assert.equal(snapshot.vars.next, undefined);
            assert.ok(!logs.some(message => message.includes('批量使用完成')));
        } else {
            assert.equal(snapshot.error, null);
        }
    };
    return { bot, inst, uses, clicks, closed, opened, logs, stacks, open, start, tick, done };
}

test('批量使用依次清理多堆，追踪迟到的内盒，跨同编号菜单只点容器中的目标', async context => {
    const env = fixture(context, [item('外盒副本'), item('内盒'), item('外盒', 2), item('外盒')]);
    const { bot, inst, stacks, open } = env;
    bot.onUse = stack => {
        if (customName(stack) === '外盒') {
            setTimeout(() => { stack.count--; }, 900);
            return;
        }
        setTimeout(() => open([null, item('确认')]), 1200);
    };
    bot.onClick = (win, slot) => {
        if (slot === 1) open([null, null, item('领取')]);
        else {
            bot.closeWindow(win);
            setTimeout(() => { bot.heldItem.count--; }, 450);
            if (env.uses.length === 4) setTimeout(() => stacks.push(item('内盒')), 6500);
        }
    };
    env.start();
    await env.tick(50000);
    env.done();
    assert.deepEqual(env.uses, ['外盒', '外盒', '外盒', '内盒', '内盒']);
    assert.deepEqual(env.clicks, [1, 2, 1, 2]);
    assert.deepEqual(env.opened, [true, true, true, true]);
    assert.deepEqual(bot.inventory.items().map(customName), ['外盒副本']);
    assert.equal(inst.bodyBusy, 0);
    assert.equal(inst._scriptVars.next, 1);
    assert.match(env.logs.join('\n'), /批量使用完成，已确认消耗 5 件，目标剩余 0 件/);
});

test('末级菜单留在原窗口时，先检查窗口背包区，再关窗复核真实背包', async context => {
    const env = fixture(context, [item('外盒')]);
    const contents = [item('外盒')];
    env.bot.onUse = () => env.open([item('领取')], contents);
    env.bot.onClick = () => { contents[0].count = 0; };
    env.bot.once('windowClose', () => { env.stacks[0].count = 0; });
    env.start();
    await env.tick();
    env.done();
    assert.equal(env.closed.length, 1);
    assert.deepEqual(env.clicks, [0]);
    assert.match(env.logs.join('\n'), /批量使用完成，已确认消耗 1 件，目标剩余 0 件/);
});

test('原菜单消耗后换成同编号陌生窗口，不自动关闭新窗口、不误报成功', async context => {
    const env = fixture(context);
    env.bot.onUse = () => env.open([item('领取')]);
    env.bot.onClick = () => {
        env.stacks[0].count--;
        env.open([item('别的菜单')]);
    };
    env.start();
    await env.tick();
    env.done(/未确认界面/);
    assert.deepEqual(env.clicks, [0]);
    assert.equal(env.closed.length, 0);
});

test('网络延迟导致暂时清空又回弹，不重复使用、不重试整步、不执行后续循环', async context => {
    const env = fixture(context);
    env.bot.onUse = stack => {
        stack.count = 0;
        setTimeout(() => { stack.count = 2; }, 600);
    };
    env.start(step, true);
    await env.tick();
    env.done(/目标剩余 2 件.*未确认背包数量减少/);
    assert.equal(env.uses.length, 1);
    assert.equal(env.inst.bodyBusy, 0);
});

test('中途背包变满，保留真实剩余并中止', async context => {
    const env = fixture(context);
    env.bot.onUse = stack => {
        stack.count--;
        env.bot.inventory.emptySlotCount = () => 0;
    };
    env.start();
    await env.tick();
    env.done(/已确认 1 件，目标剩余 1 件.*背包已满/);
    assert.equal(env.uses.length, 1);
});

for (const [label, setup, reason] of [
    ['背包已满', env => { env.bot.inventory.emptySlotCount = () => 0; }, /背包已满/],
    ['已有窗口', env => env.open([item('确认')]), /已有窗口/],
    ['光标有物品', env => { env.bot.inventory.selectedItem = item('其他'); }, /光标/],
    ['装备未完成', env => { env.bot.equip = () => new Promise(() => {}); }, /切换手持物超时/],
    ['拿错物品', env => { env.bot.equip = () => { env.bot.heldItem = item('外盒副本'); }; }, /手持物/],
]) {
    test(`${label}时不发出使用和点击`, async context => {
        const env = fixture(context);
        setup(env);
        env.start();
        await env.tick();
        env.done(reason);
        assert.equal(env.uses.length + env.clicks.length, 0);
        assert.equal(env.inst.bodyBusy, 0);
    });
}

for (const [label, buttons, reason] of [
    ['多个同名按钮', [item('领取'), item('领取')], /多个匹配按钮/],
    ['未知菜单', [item('领取其他')], /未确认界面/],
]) {
    test(`${label}时不猜槽位、不关窗`, async context => {
        const env = fixture(context);
        env.bot.onUse = () => env.open(buttons);
        env.start();
        await env.tick();
        env.done(reason);
        assert.equal(env.uses.length, 1);
        assert.equal(env.clicks.length + env.closed.length, 0);
    });
}

for (const mode of ['玩家接管', '换世界', '跨服', '手动停止']) {
    test(`${mode}中断等待后不会继续点菜单或释放新任务的锁`, async context => {
        const env = fixture(context);
        env.bot.onUse = () => env.open([item('领取')]);
        env.start();
        await env.tick(450);
        assert.equal(env.uses.length, 1);
        if (mode === '玩家接管') env.inst.markManualGuiIntent();
        if (mode === '跨服') env.bot.emit('login');
        if (mode === '换世界') {
            env.inst._worldEpoch++;
            env.inst.bodyBusy = 123456;
            env.bot.emit('spawn');
        }
        if (mode === '手动停止') env.inst.stopScript();
        await env.tick();
        env.done(mode === '手动停止' ? null : /玩家已接管|取消/);
        assert.equal(env.clicks.length + env.closed.length, 0);
        assert.equal(env.inst.bodyBusy, mode === '换世界' ? 123456 : 0);
        assert.equal(env.inst._scriptVars.next, undefined);
    });
}

test('点击无回执时只发一次，释放交易监听', async context => {
    const env = fixture(context);
    env.bot.onUse = () => env.open([item('领取')]);
    env.bot.onClick = () => new Promise(() => {});
    env.start();
    await env.tick();
    env.done(/窗口点击超时/);
    assert.deepEqual(env.clicks, [0]);
    assert.equal(env.uses.length, 1);
    assert.equal(env.bot._client.listenerCount('set_slot'), 1);
});

test('无匹配物品时提示未执行，不宣称消耗成功', async context => {
    const env = fixture(context, [item('外盒副本')]);
    env.start();
    await env.tick();
    env.done();
    assert.equal(env.uses.length, 0);
    assert.match(env.logs.join('\n'), /未匹配到目标/);
    assert.ok(!env.logs.some(message => message.includes('批量使用完成')));
});

test('无效批次不会降级为使用任意手持物，普通 use_item 保持原行为', async context => {
    const env = fixture(context);
    env.bot.heldItem = item('其他');
    for (const invalid of [null, {}, { items: [] }, { items: ['§a'] }, { items: ['a', '§ba'] }, { ...batch, buttons: ['a', 'a'] }]) {
        env.start({ ...step, batch: invalid });
        await env.tick();
        env.done(/批量使用/);
    }
    assert.deepEqual(env.uses, []);
    env.start({ do: 'use_item' });
    await env.tick();
    env.done();
    assert.deepEqual(env.uses, ['其他']);
});
