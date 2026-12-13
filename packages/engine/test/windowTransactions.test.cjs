const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: flush } = require('node:timers/promises');
const { ServerEvents } = require('@mcbot/protocol');
const installScript = require('../src/modules/script_engine');
const installWindow = require('../src/modules/window_gui');

function makeWindow(id = 4, label = '前往大厅') {
    const item = { name: 'paper', displayName: label, count: 1 };
    const win = Object.assign(new EventEmitter(), { id, title: '菜单', slots: [null, item, null] });
    win.updateSlot = (slot, value) => { win.slots[slot] = value; };
    return win;
}

function fixture(context) {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    const tick = async (ms) => {
        await flush();
        context.mock.timers.tick(ms);
        await flush();
    };
    const clicks = [];
    const events = [];
    const closed = [];
    const win = makeWindow();
    const bot = Object.assign(new EventEmitter(), {
        _client: new EventEmitter(), entity: {}, username: 'test', currentWindow: win,
        inventory: { items: () => [{ name: 'clock', count: 1 }] },
        clickWindow: async (...args) => { clicks.push(args); },
        closeWindow(target) {
            closed.push(target);
            bot.currentWindow = null;
            bot.emit('windowClose', target);
        },
        equip: async () => {},
    });
    const io = {
        to() { return io; },
        emit(event, data) { events.push({ event, ...data }); },
    };
    const inst = {
        bot, _epoch: 1, _worldEpoch: 10, io, config: {}, hasWatchers: () => true,
        uiLog() {}, cleanupHooks: [],
    };
    installScript(inst);
    installWindow(inst);
    const open = (target) => {
        bot.currentWindow = target;
        bot.emit('windowOpen', target);
    };
    open(win);
    const dispose = () => {
        for (const cleanup of inst.cleanupHooks) cleanup();
    };
    context.after(dispose);
    return { win, bot, inst, clicks, events, closed, tick, open, dispose };
}

test('两种脚本点击等待原窗口稳定，切换同编号窗口时不发包也不重试', async (context) => {
    const { inst, clicks, tick, open, events } = fixture(context);
    for (const action of ['click_slot', 'find_and_click_slot']) {
        inst.runSteps([{ do: action, slot: 1, item: '大厅', save_slot: 'found', retry: 2 }]);
        await tick(200);
        open(makeWindow());
        await tick(200);
        assert.equal(inst._runningScript, null);
        assert.equal(inst._scriptVars.found, undefined);
        assert.match(inst._scriptRuntime.error.message, /窗口已切换/);
    }
    assert.equal(events.filter(entry => entry.event === ServerEvents.SCRIPT_ERROR).length, 2);
    assert.deepEqual(clicks, []);
});

test('跨世界只使旧窗口失效，后续普通步骤和新窗口仍可用', async (context) => {
    const { inst, clicks, tick, open, win, closed } = fixture(context);
    inst.runSteps([
        { do: 'click_slot', slot: 1 },
        { do: 'set_var', name: 'after', value: 1 },
    ]);
    inst._worldEpoch++;
    await tick(200);
    assert.equal(inst._scriptVars.after, 1);
    assert.equal(inst.getWindow(), null);
    assert.equal(inst.closeGui(win.id), false);
    await assert.rejects(inst.clickWindowSlot(1), /窗口已切换/);
    assert.deepEqual(closed, []);
    assert.deepEqual(clicks, []);
    open(makeWindow());
    const result = inst.clickWindowSlot(1, 1, 0, win.id);
    await tick(150);
    assert.equal((await result).id, win.id);
    assert.deepEqual(clicks, [[1, 1, 0]]);
});

test('查找点击与手动点击共享事务，确认后才写 save_slot', async (context) => {
    const { inst, clicks, tick } = fixture(context);
    inst.runSteps([{ do: 'find_and_click_slot', item: '大厅', button: '1', save_slot: 'found' }]);
    await tick(200);
    await tick(200);
    assert.equal(inst._scriptVars.found, undefined);
    await assert.rejects(inst.clickWindowSlot(0), /尚未完成/);
    await tick(150);
    assert.equal(inst._scriptVars.found, 1);
    assert.deepEqual(clicks, [[1, 1, 0]]);
    await tick(300);
    await tick(200);
    await tick(200);
    assert.equal(inst._runningScript, null);
});

test('脚本点击被拒后只发一笔，保留原变量和错误，移除重同步监听', async (context) => {
    const { inst, bot, clicks, tick } = fixture(context);
    bot.clickWindow = async (...args) => {
        clicks.push(args);
        bot._client.emit('window_items', { windowId: 4, items: [] });
        throw new Error('Server rejected transaction');
    };
    inst._scriptVars.found = 17;
    inst.runSteps([{ do: 'find_and_click_slot', item: '大厅', retry: 4, save_slot: 'found' }]);
    await tick(200);
    await tick(200);
    await tick(6000);
    assert.equal(inst._runningScript, null);
    assert.equal(inst._scriptVars.found, 17);
    assert.match(inst._scriptRuntime.error.message, /未自动重试/);
    assert.deepEqual(clicks, [[1, 0, 0]]);
    assert.equal(bot._client.listenerCount('window_items'), 0);
    assert.equal(bot._client.listenerCount('set_slot'), 1);
});

test('停止正在等待回执的脚本时释放运行槽，已发出的点击仍独占窗口至结算', async (context) => {
    const { inst, bot, tick } = fixture(context);
    let release;
    bot.clickWindow = () => new Promise(resolve => { release = resolve; });
    inst.runSteps([{ do: 'find_and_click_slot', item: '大厅', save_slot: 'found' }]);
    await tick(200);
    await tick(200);
    inst.stopScript();
    await flush();
    assert.equal(inst._runningScript, null);
    await assert.rejects(inst.clickWindowSlot(0), /尚未完成/);
    release();
    await tick(150);
    assert.equal(inst._scriptVars.found, undefined);
    assert.equal(bot._client.listenerCount('window_items'), 0);
});

test('迟到的拒绝与旧窗口更新不能污染同编号新窗口或解除下一笔锁', async (context) => {
    const { inst, bot, win, open, tick, events } = fixture(context);
    let rejectOld;
    bot.clickWindow = () => new Promise((_, reject) => { rejectOld = reject; });
    const first = assert.rejects(inst.clickWindowSlot(1), /已切换/);
    win.emit('updateSlot', 1);
    const replacement = makeWindow(4, '新界面');
    open(replacement);
    bot.clickWindow = async () => {};
    const second = inst.clickWindowSlot(0);
    await first;
    rejectOld(new Error('Server rejected transaction'));
    await tick(120);
    await assert.rejects(inst.clickWindowSlot(1), /尚未完成/);
    await tick(30);
    assert.equal((await second).slots[1].name, '新界面');
    assert.ok(!events.some(entry => entry.event === ServerEvents.WINDOW_UPDATE));
    assert.equal(bot._client.listenerCount('window_items'), 0);
});

test('点击未返回时换世界、超时与清理均能结束事务并移除监听', async (context) => {
    const { inst, bot, open, tick, dispose } = fixture(context);
    bot.clickWindow = () => new Promise(() => {});
    const first = assert.rejects(inst.clickWindowSlot(0), /已切换/);
    inst._worldEpoch++;
    await tick(100);
    await first;
    open(makeWindow());
    const second = assert.rejects(inst.clickWindowSlot(0), /点击超时/);
    await tick(7000);
    await second;
    assert.equal(bot._client.listenerCount('window_items'), 0);
    const last = assert.rejects(inst.clickWindowSlot(1), /失效/);
    dispose();
    await last;
    assert.equal(bot._client.listenerCount('window_items'), 0);
    assert.equal(bot._client.listenerCount('set_slot'), 0);
    await assert.rejects(inst.clickWindowSlot(1), /切换/);
});

test('同一实例重新挂载窗口模块会取消旧事务，保留新监听和新窗口', async (context) => {
    const { inst, bot, tick, open } = fixture(context);
    bot.clickWindow = () => new Promise(() => {});
    const oldClick = inst.clickWindowSlot;
    const previous = assert.rejects(oldClick(1), /失效/);
    inst._connEpoch = 2;
    installWindow(inst);
    open(makeWindow(4, '重连'));
    await previous;
    assert.equal(bot.listenerCount('windowOpen'), 1);
    assert.equal(bot._client.listenerCount('set_slot'), 1);
    await assert.rejects(oldClick(1), /切换/);
    bot.clickWindow = async () => {};
    const latest = inst.clickWindowSlot(1);
    await tick(150);
    assert.equal((await latest).slots[1].name, '重连');
});

test('菜单探查沿点击路径进入子菜单，使用同一点击锁且只关闭目标窗口', async (context) => {
    const { inst, bot, clicks, tick, open, closed } = fixture(context);
    const submenu = makeWindow(5, '子菜单');
    bot.activateItem = () => open(makeWindow());
    bot.clickWindow = async (...args) => { clicks.push(args); open(submenu); };
    const result = inst.exploreMenuItem('clock', { clickPath: ['大厅'] });
    await flush();
    await assert.rejects(inst.clickWindowSlot(1), /尚未完成/);
    await tick(150);
    await tick(500);
    assert.equal((await result).window.id, 5);
    assert.deepEqual(clicks, [[1, 0, 0]]);
    assert.deepEqual(closed, [submenu]);
    assert.equal(bot.listenerCount('windowOpen'), 1);
});

test('菜单探查等待期间跨世界不点击、不关闭新窗口，移除临时监听', async (context) => {
    const { inst, bot, clicks, open, closed } = fixture(context);
    bot.activateItem = () => {};
    const result = assert.rejects(inst.exploreMenuItem('clock', { clickPath: ['大厅'] }), /失效/);
    await flush();
    assert.equal(bot.listenerCount('windowOpen'), 2);
    inst._worldEpoch++;
    open(makeWindow());
    await result;
    assert.deepEqual(clicks, []);
    assert.deepEqual(closed, []);
    assert.equal(bot.listenerCount('windowOpen'), 1);
});
