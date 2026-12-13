'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const deferred = require('./deferred.cjs');
const gotoWithTimeout = require('../src/utils/gotoWithTimeout');
const { createTaskRun } = require('../src/utils/taskRun');
const mountMine = require('../src/modules/automine');
const mountFarm = require('../src/modules/auto_farm');
const { createFarmSweeper } = require('../src/modules/farm_sweep');

const flush = () => new Promise(resolve => setImmediate(resolve));
const pos = new Vec3(1, 64, 0);
const wheat = { name: 'wheat', type: 4, metadata: 7, position: pos };
const air = { name: 'air', type: 0, position: pos };
const soil = { name: 'farmland', type: 5, position: pos.offset(0, -1, 0) };
const seed = { name: 'wheat_seeds', count: 12 };

function setup(context) {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
    context.mock.method(Math, 'random', () => 0.5);
    const bot = Object.assign(new EventEmitter(), {
        entity: { position: new Vec3(0, 64, 0) },
        inventory: { slots: Array(46).fill(null), items: () => [seed] },
        pathfinder: {
            goal: null,
            goto(goal) { this.goal = goal; return Promise.resolve(); },
            setGoal(goal) { this.goal = goal; },
        },
        crop: wheat,
        blockAt(point) { return point.y < 64 ? soil : this.crop; },
        findBlocks: () => [pos, pos.clone()],
        dig: context.mock.fn(async () => { bot.crop = air; }),
        lookAt: async () => {},
        equip: async () => {},
        placeBlock: context.mock.fn(async () => { bot.crop = { ...wheat, metadata: 0 }; }),
    });
    const inst = {
        bot, _epoch: 1, _worldEpoch: 1, cleanupHooks: [], timers: [],
        config: { settings: {} }, uiLog() {}, makeMovements: () => ({}),
        getMcData: () => ({ blocksByName: { wheat: { id: 4 } } }),
        clearPathfinderGoal: context.mock.fn(),
    };
    let first = true;
    bot.on('spawn', () => { if (!first) inst._worldEpoch++; first = false; });
    context.after(() => {
        for (const cleanup of inst.cleanupHooks) cleanup();
        assert.equal(inst.clearPathfinderGoal.mock.callCount(), 0);
        assert.equal(bot.listenerCount('spawn'), 1);
        assert.equal(inst.timers.length, 0);
    });
    const advance = async ms => { context.mock.timers.tick(ms); await flush(); };
    return { inst, bot, advance };
}

function mine(inst) {
    const previous = process.env.AUTOMINE_TEST;
    process.env.AUTOMINE_TEST = '1';
    try { mountMine(inst); } finally {
        if (previous === undefined) delete process.env.AUTOMINE_TEST;
        else process.env.AUTOMINE_TEST = previous;
    }
    inst.autoMineTask._manualTick = true;
    inst.toggleAutoMine(true, ['wheat']);
    return inst._mineInternals;
}

test('goto 超时只清本次目标，迟到拒绝不影响接管的目标', async context => {
    const { bot, inst, advance } = setup(context);
    const path = deferred();
    const next = {};
    bot.pathfinder.goto = goal => { bot.pathfinder.goal = goal; return path.promise; };
    const timed = assert.rejects(gotoWithTimeout(bot, {}, 30, { botInstance: inst }), /超时/);
    bot.pathfinder.goal = next;
    await advance(30);
    await timed;
    path.reject(Error('迟到拒绝'));
    await flush();
    assert.equal(bot.pathfinder.goal, next);
    bot.pathfinder.goto = goal => { bot.pathfinder.goal = goal; return new Promise(() => {}); };
    const again = assert.rejects(gotoWithTimeout(bot, {}, 30), /超时/);
    await advance(30);
    await again;
    assert.equal(bot.pathfinder.goal, null);
});

test('goto 同一 goal 对象复用时旧等待不能清新目标，首登不取消，二次 spawn 立即取消', async context => {
    const { bot, inst } = setup(context);
    const goal = {};
    const first = createTaskRun(inst);
    bot.pathfinder.goto = target => { bot.pathfinder.goal = target; return new Promise(() => {}); };
    const old = assert.rejects(gotoWithTimeout(bot, goal, 30000, { taskRun: first }), /取消/);
    const latest = assert.rejects(gotoWithTimeout(bot, goal, 30000, { botInstance: inst }), /取消/);
    await old;
    assert.equal(first.current(), true);
    first.cancel();
    bot.emit('spawn');
    assert.equal(bot.pathfinder.goal, goal);
    bot.emit('spawn');
    await latest;
    assert.equal(bot.pathfinder.goal, null);
});

test('脚本停止信号立即取消寻路，清理监听且不覆盖后来接管的移动', async context => {
    const { bot, inst } = setup(context);
    const controller = new AbortController();
    const other = {};
    bot.pathfinder.goto = goal => { bot.pathfinder.goal = goal; return new Promise(() => {}); };
    const opts = { botInstance: inst, signal: controller.signal };
    const result = assert.rejects(gotoWithTimeout(bot, {}, 60000, opts), /取消/);
    bot.pathfinder.goal = other;
    controller.abort();
    await result;
    await assert.rejects(gotoWithTimeout(bot, {}, 60000, opts), /取消/);
    assert.equal(bot.pathfinder.goal, other);
    assert.equal(bot.listenerCount('spawn'), 1);
});

test('农场寻路被接管后结束本轮，旧协程不再抢占后续目标', async context => {
    const { inst, bot } = setup(context);
    const distant = new Vec3(20, 64, 0);
    bot.findBlocks = () => [distant, distant.offset(1, 0, 0)];
    bot.pathfinder.goto = context.mock.fn(goal => { bot.pathfinder.goal = goal; return new Promise(() => {}); });
    mountFarm(inst);
    inst.toggleAutoFarm(true);
    const next = {};
    const owner = createTaskRun(inst);
    const action = assert.rejects(gotoWithTimeout(bot, next, 30000, { botInstance: inst, taskRun: owner }), /取消/);
    await flush();
    assert.equal(inst.farmTask._isRunning, false);
    assert.equal(bot.pathfinder.goto.mock.callCount(), 2);
    inst.toggleAutoFarm(false);
    assert.equal(bot.pathfinder.goal, next);
    owner.cancel();
    await action;
    assert.equal(bot.pathfinder.goal, null);
});

test('挖矿等待实体、身体空闲和扫描异常后都能继续调度', async context => {
    const { bot, inst, advance } = setup(context);
    const { task, tick } = mine(inst);
    task._manualTick = false;
    const entity = bot.entity;
    bot.entity = null;
    await tick();
    assert.ok(task._tickTimer);
    bot.entity = entity;
    inst.isBodyBusy = () => true;
    await advance(500);
    inst.isBodyBusy = () => false;
    bot.findBlocks = () => { throw Error('区块未加载'); };
    await advance(500);
    assert.ok(task._tickTimer);
    bot.findBlocks = () => [pos];
    await advance(1000);
    assert.equal(task.state, 'APPROACH');
});

test('挖矿重启、切世界和停止都不误清其他目标，也不写回旧队列', async context => {
    const { bot, inst } = setup(context);
    const { task, tick } = mine(inst);
    const path = deferred();
    bot.pathfinder.goto = goal => { bot.pathfinder.goal = goal; return path.promise; };
    await tick();
    const prior = tick();
    const foreign = bot.pathfinder.goal = {};
    inst.toggleAutoMine(true, ['wheat']);
    await prior;
    assert.equal(bot.pathfinder.goal, foreign);
    assert.equal(task.state, 'SCAN');
    assert.deepEqual(task.queue, []);
    await tick();
    const pending = tick();
    bot.emit('spawn');
    assert.equal(task.state, 'APPROACH');
    bot.emit('spawn');
    await pending;
    assert.equal(task.state, 'SCAN');
    assert.equal(task.approachFails, 0);
    assert.equal(task._current, null);
    assert.equal(bot.pathfinder.goal, null);
    bot.pathfinder.goal = foreign;
    inst.stopAutoMine();
    path.resolve();
    await flush();
    assert.equal(task.state, 'IDLE');
    assert.equal(bot.pathfinder.goal, foreign);
});

test('挖矿脚本等待可取消，等待已有脚本超时不能强行启动回收脚本', async context => {
    const { bot, inst, advance } = setup(context);
    const { task, tick } = mine(inst);
    bot.inventory.slots.fill(seed);
    inst._runningScript = { name: 'other' };
    inst._scripts = { recycle: {} };
    inst.startScript = context.mock.fn();
    const config = { targets: ['wheat'], onFull: { fallbackScript: 'recycle', scriptTimeout: 0.3 } };
    inst.toggleAutoMine(true, config);
    await tick();
    const old = tick();
    await flush();
    assert.equal(task.waitingScript, true);
    inst.toggleAutoMine(true, config);
    await old;
    assert.equal(task.waitingScript, false);
    await tick();
    const wait = tick();
    await flush();
    await advance(300);
    await wait;
    assert.equal(inst.startScript.mock.callCount(), 0);
    assert.equal(task.active, false);
});

test('挖矿合并相同坐标，挖后回滚不记产量，停止只中断自己的挖掘', async context => {
    const { bot, inst, advance } = setup(context);
    const { task, tick } = mine(inst);
    await tick();
    await tick();
    assert.deepEqual(task.queue, []);
    const work = tick();
    await flush();
    bot.crop = wheat;
    await advance(400);
    await work;
    assert.equal(task.stats.total, 0);
    bot.stopDigging = context.mock.fn();
    bot.dig = block => { bot.targetDigBlock = block; return new Promise(() => {}); };
    for (const replaced of [true, false]) {
        inst.toggleAutoMine(true, ['wheat']);
        await tick();
        await tick();
        const pending = tick();
        await flush();
        if (replaced) bot.targetDigBlock = {};
        inst.stopAutoMine();
        await pending;
        assert.equal(bot.stopDigging.mock.callCount(), replaced ? 0 : 1);
    }
});

test('农场仅收一次，确认回滚、补种前被占用或作物恢复均不重复操作', async context => {
    const { bot, inst, advance } = setup(context);
    mountFarm(inst);
    inst.toggleAutoFarm(true);
    await flush();
    bot.crop = wheat;
    await advance(400);
    assert.equal(inst.getFarmStats().totalHarvested, 0);
    assert.equal(bot.dig.mock.callCount(), 1);
    inst.toggleAutoFarm(true);
    await flush();
    await advance(400);
    bot.crop = { ...wheat, metadata: 1 };
    await advance(150);
    assert.equal(bot.placeBlock.mock.callCount(), 0);
    assert.equal(inst.getFarmStats().totalHarvested, 1);
    assert.equal(inst.getFarmStats().totalPlanted, 0);
    inst.toggleAutoFarm(false);
    assert.equal(inst.timers.length, 0);
});

test('农场切世界后新一轮不被旧 finally 解锁，弱网挖掘有界且可再次启动', async context => {
    const { inst, bot, advance } = setup(context);
    mountFarm(inst);
    const dig = deferred();
    bot.dig = context.mock.fn(() => dig.promise);
    inst.toggleAutoFarm(true);
    bot.emit('spawn');
    assert.equal(bot.dig.mock.callCount(), 1);
    bot.emit('spawn');
    await flush();
    assert.equal(bot.dig.mock.callCount(), 2);
    assert.equal(inst.farmTask._isRunning, true);
    assert.equal(inst.timers.length, 1);
    await advance(30000);
    assert.equal(inst.farmTask._isRunning, false);
    bot.dig = async () => { bot.crop = air; };
    inst.toggleAutoFarm(true);
    await flush();
    await advance(400);
    await advance(150);
    await advance(200);
    dig.reject(Error('late'));
    await flush();
    assert.equal(inst.getFarmStats().totalPlanted, 1);
    assert.equal(inst.getFarmStats().totalHarvested, 1);
});

test('高延迟下等待回滚再记账，扫田接受超过默认 1500ms 的补种确认', async context => {
    const { inst, bot, advance } = setup(context);
    bot.player = { ping: 900 };
    mountFarm(inst);
    inst.toggleAutoFarm(true);
    await flush();
    await advance(1000);
    assert.equal(inst.getFarmStats().totalHarvested, 0);
    bot.crop = wheat;
    await advance(800);
    assert.equal(inst.getFarmStats().totalHarvested, 0);
    assert.equal(bot.placeBlock.mock.callCount(), 0);
    inst.toggleAutoFarm(false);

    const placed = deferred();
    bot.crop = air;
    bot.placeBlock = context.mock.fn(() => placed.promise);
    const sweeper = createFarmSweeper(bot, { lineOfSight: () => true }, { placeGapMs: 0 });
    const work = sweeper.actHere([{ kind: 'plant', pos }]);
    await flush();
    await advance(1600);
    bot.crop = { ...wheat, metadata: 0 };
    placed.resolve();
    assert.equal((await work).planted, 1);
    assert.equal(bot.placeBlock.mock.callCount(), 1);
});

test('等骨粉装备期间作物已成熟，跳过激活和计数', async context => {
    const { inst, bot } = setup(context);
    bot.crop = { ...wheat, metadata: 2 };
    bot.inventory.items = () => [{ name: 'bone_meal' }];
    const equip = deferred();
    bot.equip = context.mock.fn(() => equip.promise);
    bot.activateBlock = context.mock.fn();
    mountFarm(inst);
    inst.toggleAutoFarm(true, { useBoneMeal: true });
    assert.equal(bot.equip.mock.callCount(), 1);
    bot.crop = wheat;
    equip.resolve();
    await flush();
    assert.equal(bot.activateBlock.mock.callCount(), 0);
    assert.equal(inst.getFarmStats().boneMealUsed, 0);
});

test('扫田并发重复坐标只收种一次，陈旧快照不会无限重做', async context => {
    const { bot, inst, advance } = setup(context);
    const harvest = { kind: 'harvest', pos };
    const plant = { kind: 'plant', pos };
    const sweeper = createFarmSweeper(bot, {
        isStand: () => false, lineOfSight: () => true, onHarvest: () => plant,
    }, { botInstance: inst, digGapMs: 0, placeGapMs: 0, confirmMs: 50 });
    const work = sweeper.sweep(() => [harvest, harvest, plant, plant]);
    await flush();
    bot.emit('spawn');
    await advance(50);
    const result = await work;
    assert.equal(result.reason, 'done');
    assert.equal(result.harvested, 1);
    assert.equal(result.planted, 1);
    assert.equal(bot.dig.mock.callCount(), 1);
    assert.equal(bot.placeBlock.mock.callCount(), 1);
});

test('扫田补种超时后不在同轮重发，晚到失败已处理', async context => {
    const { bot, advance } = setup(context);
    const place = deferred();
    bot.crop = air;
    bot.placeBlock = context.mock.fn(() => place.promise);
    const sweeper = createFarmSweeper(bot, { isStand: () => false, lineOfSight: () => true },
        { placeConcurrency: 0, placeGapMs: 0, placeTimeoutMs: 50 });
    const work = sweeper.sweep(() => [{ kind: 'plant', pos }]);
    await flush();
    await advance(50);
    const result = await work;
    assert.equal(result.failed, 1);
    assert.equal(result.planted, 0);
    assert.equal(bot.placeBlock.mock.callCount(), 1);
    place.reject(Error('late'));
    await flush();
});

test('扫田切世界中断并发补种，旧回包不触发记账钩子', async context => {
    const { bot, inst } = setup(context);
    bot.emit('spawn');
    bot.crop = air;
    bot.heldItem = seed;
    const place = deferred();
    bot.placeBlock = context.mock.fn(() => place.promise);
    const onPlant = context.mock.fn();
    const sweeper = createFarmSweeper(() => bot, { lineOfSight: () => true, onPlant },
        { botInstance: inst, placeGapMs: 0 });
    const work = assert.rejects(sweeper.actHere([{ kind: 'plant', pos }, { kind: 'plant', pos: pos.offset(1, 0, 0) }]), /取消/);
    await flush();
    assert.equal(bot.placeBlock.mock.callCount(), 2);
    bot.emit('spawn');
    await work;
    place.resolve();
    await flush();
    assert.equal(onPlant.mock.callCount(), 0);
    assert.equal(sweeper.stats.planted, 0);
});
