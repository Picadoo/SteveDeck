'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { Vec3 } = require('vec3');
const deferred = require('./deferred.cjs');
const { watchWorld } = require('../src/utils/taskRun');
const mountCombat = require('../src/modules/combat');
const mountHunter = require('../src/modules/mob_hunter');
const mountInteract = require('../src/modules/interact');
const mountFishing = require('../src/modules/fishing');

const flush = () => new Promise(resolve => setImmediate(resolve));
const rod = { name: 'fishing_rod', slot: 37 };

function setup(context) {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
    context.mock.method(Math, 'random', () => 0.5);
    const load = Module._load;
    context.mock.method(Module, '_load', function (request, ...args) {
        if (request === '../adapters') return { getServerAdapter: () => null };
        return load.call(this, request, ...args);
    });
    const target = { id: 2, name: 'zombie', type: 'mob', position: new Vec3(3, 64, 0), health: 20 };
    const bot = Object.assign(new EventEmitter(), {
        username: 'test',
        entity: { id: 1, position: new Vec3(0, 64, 0), yaw: 0 },
        entities: { 2: target },
        pathfinder: {
            goal: null, setMovements() {},
            setGoal: context.mock.fn(function (goal) { this.goal = goal; }),
        },
        inventory: { items: () => [rod] },
        heldItem: rod,
        setControlState: context.mock.fn(),
        clearControlStates: context.mock.fn(),
        equip: async () => {},
        lookAt: async () => {},
        look: async () => {},
        swingArm: context.mock.fn(),
        activateEntity: context.mock.fn(),
        activateEntityAt: context.mock.fn(),
        activateItem: context.mock.fn(),
        activateBlock: context.mock.fn(),
        attack: context.mock.fn(),
        fish: context.mock.fn(() => new Promise(() => {})),
    });
    const inst = {
        bot, _epoch: 1, _worldEpoch: 1, cleanupHooks: [], timers: [],
        config: { settings: {} }, uiLog: context.mock.fn(), makeMovements: () => ({}),
        clearPathfinderGoal: context.mock.fn(),
    };
    let first = true;
    bot.on('spawn', () => { if (!first) inst._worldEpoch++; first = false; });
    const cleanup = () => {
        for (const hook of inst.cleanupHooks.splice(0)) hook();
    };
    context.after(() => {
        cleanup();
        assert.equal(inst.timers.length, 0);
        assert.equal(inst.clearPathfinderGoal.mock.callCount(), 0);
        assert.equal(bot.clearControlStates.mock.callCount(), 0);
        assert.equal(bot.listenerCount('spawn'), 1);
        for (const event of ['death', 'respawn', 'entityDead', 'entityGone', 'entityHurt']) {
            assert.equal(bot.listenerCount(event), 0);
        }
    });
    const advance = async ms => { context.mock.timers.tick(ms); await flush(); };
    return { inst, bot, target, advance, cleanup };
}

test('同一连接的六个模块共用一次 spawn 订阅，回调异常和旧清理不影响其他模块', context => {
    const { inst, bot } = setup(context);
    const errors = context.mock.method(console, 'error', () => {});
    const updates = [];
    for (let index = 0; index < 6; index++) {
        watchWorld(inst, () => {
            if (index === 1) throw Error('fixture');
            updates.push(index);
        });
    }
    assert.equal(bot.listenerCount('spawn'), 2);
    bot.emit('spawn');
    assert.deepEqual(updates, []);
    bot.emit('spawn');
    assert.deepEqual(updates, [0, 2, 3, 4, 5]);
    assert.equal(errors.mock.callCount(), 1);
    const previous = inst.cleanupHooks.splice(0);
    for (const cleanup of previous) cleanup();
    assert.equal(bot.listenerCount('spawn'), 1);
    watchWorld(inst, () => updates.push(6));
    for (const cleanup of previous) cleanup();
    bot.emit('spawn');
    assert.equal(updates.at(-1), 6);
});

test('战斗选怪在密集、空场、等距和边界距离下与稳定全排序一致', async context => {
    const { inst, bot, advance, target } = setup(context);
    mountCombat(inst);
    for (let id = 3; id <= 400; id++) {
        bot.entities[id] = {
            ...target, id, name: id % 7 === 0 ? 'armor_stand' : 'zombie',
            position: new Vec3(id % 9 - 4, 64 + id % 3, id % 5 - 2),
            type: id % 4 === 0 ? 'player' : 'mob', health: id % 11 === 0 ? 0 : 20,
        };
    }
    for (const limit of [1, 2, 5, 10, 12, 0]) {
        inst.combatConfig = { ...inst.combatConfig, enabled: true, maxTargets: limit, range: 4 };
        const distance = entity => bot.entity.position.distanceTo(entity.position);
        const expected = Object.values(bot.entities)
            .filter(entity => entity.name !== 'armor_stand' && entity.type === 'mob' && entity.health > 0 && distance(entity) <= 4)
            .sort((left, right) => distance(left) - distance(right)).slice(0, limit);
        bot.attack.mock.resetCalls();
        await advance(400);
        assert.deepEqual(bot.attack.mock.calls.map(call => call.arguments[0].id), expected.map(entity => entity.id));
    }
    inst.combatConfig.maxTargets = 2;
    bot.entities = { 2: { ...target, position: new Vec3(4, 64, 0) } };
    await advance(400);
    assert.equal(bot.attack.mock.callCount(), 1);
    bot.entities = {};
    await advance(400);
    assert.equal(bot.attack.mock.callCount(), 1);
});

test('战斗重开不等旧转向，旧 finally 不解锁新攻击，首登保留操作', async context => {
    const { inst, bot, advance } = setup(context);
    mountCombat(inst);
    assert.equal(inst.timers.length, 0);
    const old = deferred();
    const next = deferred();
    bot.lookAt = context.mock.fn(() => next.promise);
    bot.lookAt.mock.mockImplementationOnce(() => old.promise);
    inst.combatConfig.enabled = true;
    await advance(400);
    inst.combatConfig.enabled = false;
    inst.combatConfig.enabled = true;
    await advance(400);
    bot.emit('spawn');
    old.resolve();
    await advance(400);
    assert.equal(bot.lookAt.mock.callCount(), 2);
    assert.equal(bot.attack.mock.callCount(), 0);
    next.resolve();
    await flush();
    assert.equal(inst.getCombatStats().attacks, 1);
    inst.combatConfig = { ...inst.combatConfig, enabled: false };
    assert.equal(inst.timers.length, 0);
});

test('战斗转向期间同 ID 换实体、切世界、身体占用均不攻击，转向卡住后恢复', async context => {
    const { inst, bot, advance } = setup(context);
    mountCombat(inst);
    inst.combatConfig.enabled = true;
    bot.emit('spawn');
    for (const change of [
        () => { bot.entities[2] = { ...bot.entities[2] }; },
        () => bot.emit('spawn'),
        () => { inst.isBodyBusy = () => true; },
    ]) {
        const look = deferred();
        bot.lookAt = () => look.promise;
        await advance(400);
        change();
        look.resolve();
        await flush();
        assert.equal(bot.attack.mock.callCount(), 0);
    }
    inst.isBodyBusy = () => false;
    bot.lookAt = () => new Promise(() => {});
    await advance(400);
    await advance(3200);
    bot.lookAt = async () => {};
    await advance(400);
    assert.equal(bot.attack.mock.callCount(), 1);
});

test('追怪密集名牌搜索仅检查邻近标牌，移动、改名和移除后重新匹配', async context => {
    const { inst, bot, advance } = setup(context);
    mountHunter(inst);
    bot.entities = {};
    for (let index = 0; index < 300; index++) {
        const position = new Vec3((index % 20) * 2 - 20, 64, Math.floor(index / 20) * 2 - 14);
        bot.entities[index + 2] = { id: index + 2, name: 'zombie', type: 'mob', position, health: 20 };
        bot.entities[index + 501] = {
            id: index + 501, name: 'armor_stand', type: 'object', position: position.offset(0, 2, 0),
            metadata: { 2: `标牌${index}` },
        };
    }
    inst.toggleMobHunter(true, { mode: 'keyword', keywords: ['指定名称'], safetyEnabled: false });
    if (process.env.STEVEDECK_BENCH === '1') {
        const samples = [];
        for (let round = 0; round < 8; round++) {
            global.gc?.();
            const start = performance.now();
            for (let tick = 0; tick < 100; tick++) await advance(350);
            if (round) samples.push(performance.now() - start);
        }
        const median = samples.sort((first, second) => first - second)[3];
        console.log(`hunter-600 iterations=100 median_ms=${median.toFixed(2)}`);
    }
    const label = bot.entities[501];
    let reads = 0;
    const initialX = label.position.x;
    Object.defineProperty(label.position, 'x', { get() { reads++; return initialX; } });
    await advance(350);
    assert.equal(inst.mobHunterTask.currentTarget, null);
    assert.ok(reads < 25, `单次搜索读取远处名牌坐标 ${reads} 次`);
    label.metadata[2] = '§a指定名称';
    label.position = bot.entities[3].position.offset(0, 2, 0);
    delete bot.entities[502];
    await advance(350);
    assert.equal(inst.mobHunterTask.currentTarget?.id, 3);
    delete bot.entities[3];
    delete bot.entities[501];
    await advance(350);
    assert.equal(inst.mobHunterTask.currentTarget, null);
    assert.equal(bot.attack.mock.callCount(), 0);
});

test('追怪复用动态目标，超时放弃；停止和安全暂停不清外部移动', async context => {
    const { inst, bot, target, advance } = setup(context);
    mountHunter(inst);
    target.position.x = 10;
    inst.toggleMobHunter(true, { mode: 'all_mobs', chaseTimeout: 1000 });
    await advance(350);
    await advance(350);
    assert.ok(bot.pathfinder.goal);
    await advance(350);
    assert.equal(bot.pathfinder.setGoal.mock.callCount(), 1);
    await advance(350);
    assert.equal(bot.pathfinder.goal, null);
    assert.equal(inst.mobHunterTask.currentTarget, null);
    const foreign = bot.pathfinder.goal = {};
    bot.entities[3] = { id: 3, username: 'nearby', type: 'player', position: target.position };
    await advance(600);
    assert.equal(inst.mobHunterTask.pausedByPlayer, true);
    inst.toggleMobHunter(false);
    assert.equal(bot.pathfinder.goal, foreign);
});

test('追怪重启和无效配置撤销延迟返回、旧瞄准和旧监听，按用户最后操作恢复战斗', async context => {
    const { inst, bot, advance } = setup(context);
    mountCombat(inst);
    mountHunter(inst);
    const config = { mode: 'all_mobs', singleTargetFocus: true };
    inst.combatConfig.enabled = true;
    inst.toggleMobHunter(true, config);
    assert.equal(inst.combatConfig.enabled, false);
    await advance(350);
    const aim = deferred();
    bot.lookAt = () => aim.promise;
    await advance(350);
    bot.emit('death');
    bot.emit('death');
    bot.emit('respawn');
    assert.equal(inst.mobHunterTask.stats.deaths, 1);
    assert.equal(inst.timers.length, 3);
    inst.toggleMobHunter(true, config);
    assert.equal(inst.timers.length, 2);
    assert.equal(bot.listenerCount('death'), 1);
    aim.resolve();
    await flush();
    assert.equal(bot.attack.mock.callCount(), 0);
    inst.toggleMobHunter(false);
    assert.equal(inst.combatConfig.enabled, true);
    inst.toggleMobHunter(true, config);
    inst.combatConfig.enabled = false;
    const invalid = inst.toggleMobHunter(true, { mode: 'keyword', keywords: [] });
    assert.equal(invalid.success, false);
    assert.equal(inst.combatConfig.enabled, false);
    assert.equal(inst.timers.length, 0);
    await advance(2500);
    assert.equal(bot.pathfinder.setGoal.mock.callCount(), 0);
});

test('追怪丢失目标释放自己按下的后退，二次 spawn 清旧目标，迟到实体事件不清同 ID 新目标', async context => {
    const { inst, bot, target, advance } = setup(context);
    mountHunter(inst);
    inst.toggleMobHunter(true, { mode: 'all_mobs' });
    await advance(350);
    await advance(350);
    assert.deepEqual(bot.setControlState.mock.calls[0].arguments, ['back', true]);
    bot.emit('spawn');
    assert.equal(inst.mobHunterTask.currentTarget, target);
    bot.emit('spawn');
    assert.deepEqual(bot.setControlState.mock.calls[1].arguments, ['back', false]);
    assert.equal(inst.mobHunterTask.currentTarget, null);
    const replacement = bot.entities[2] = { ...target };
    await advance(350);
    bot.emit('entityGone', target);
    assert.equal(inst.mobHunterTask.currentTarget, replacement);
});

test('追怪转向后重新确认距离，击杀仅对同一实体结算一次', async context => {
    const { inst, bot, target, advance } = setup(context);
    mountHunter(inst);
    inst.toggleMobHunter(true, { mode: 'all_mobs', singleTargetFocus: true });
    await advance(350);
    const aim = deferred();
    bot.lookAt = () => aim.promise;
    await advance(350);
    target.position.x = 10;
    aim.resolve();
    await flush();
    assert.equal(bot.attack.mock.callCount(), 0);
    target.position.x = 3;
    await advance(350);
    assert.equal(bot.attack.mock.callCount(), 1);
    bot.emit('entityDead', target);
    bot.emit('entityGone', target);
    assert.equal(inst.getMobHunterStats().totalKills, 1);
});

test('死亡后 respawn 接着 spawn 只在新世界回点一次，普通切服不回点', async context => {
    const { inst, bot, advance } = setup(context);
    bot.entities = {};
    bot.emit('spawn');
    mountHunter(inst);
    inst.toggleMobHunter(true, { mode: 'all_mobs' });
    bot.emit('death');
    bot.emit('respawn');
    await advance(1200);
    bot.emit('spawn');
    await advance(800);
    assert.equal(bot.pathfinder.setGoal.mock.callCount(), 0);
    await advance(1200);
    assert.equal(bot.pathfinder.setGoal.mock.callCount(), 1);
    assert.equal(inst.timers.length, 2);
    const foreign = bot.pathfinder.goal = {};
    bot.emit('spawn');
    await advance(3000);
    assert.equal(bot.pathfinder.goal, foreign);
    assert.equal(bot.pathfinder.setGoal.mock.callCount(), 1);
});

test('同一 NPC 并发交互只调用一次，拒绝时不报成功，空目标不匹配最近实体', async context => {
    const { inst, bot } = setup(context);
    mountInteract(inst);
    const look = deferred();
    bot.lookAt = () => look.promise;
    const first = inst.interactWithNPC('2');
    const next = inst.interactWithNPC(2);
    bot.emit('spawn');
    look.resolve();
    const result = await Promise.all([first, next]);
    assert.deepEqual(result[0], result[1]);
    assert.equal(bot.activateEntity.mock.callCount(), 1);
    assert.equal(bot.activateEntityAt.mock.callCount(), 0);
    bot.activateEntity = async () => { throw Error('交互被拒绝'); };
    await assert.rejects(inst.interactWithNPC('2'), /被拒绝/);
    await assert.rejects(inst.interactWithNPC(' '), /指定交互目标/);
    await assert.rejects(inst.interactWithNPC('3'), /未找到/);
});

test('转向后重查实体及方块，切世界与清理立即中断悬挂操作', async context => {
    const { inst, bot, target, cleanup } = setup(context);
    mountInteract(inst);
    bot.emit('spawn');
    const look = deferred();
    bot.lookAt = () => look.promise;
    const npc = assert.rejects(inst.interactWithNPC('2'), /已离开/);
    bot.entities[2] = { ...target };
    look.resolve();
    await npc;
    assert.equal(bot.activateEntity.mock.callCount(), 0);
    const block = { name: 'stone', type: 1, position: target.position };
    bot.blockAt = () => block;
    const action = inst.interactWithBlock(3, 64, 0);
    bot.blockAt = () => ({ ...block, name: 'air', type: 0 });
    await assert.rejects(action, /已变化/);
    assert.equal(bot.activateBlock.mock.callCount(), 0);
    bot.lookAt = () => new Promise(() => {});
    const old = assert.rejects(inst.attackEntityById(2), /取消/);
    bot.emit('spawn');
    await old;
    const pending = assert.rejects(inst.attackEntityById(2), /取消/);
    cleanup();
    await pending;
    assert.equal(bot.attack.mock.callCount(), 0);
});

test('同世界编号但连接或 bot 已更换，旧交互不得继续', async context => {
    const { inst, bot } = setup(context);
    mountInteract(inst);
    const look = deferred();
    bot.lookAt = () => look.promise;
    const action = assert.rejects(inst.attackEntityById(2), /取消/);
    inst._epoch++;
    inst.bot = { entity: bot.entity, entities: bot.entities };
    look.resolve();
    await action;
    assert.equal(bot.attack.mock.callCount(), 0);
});

test('远处 NPC 寻路失败不发送交互，转向和激活均有超时', async context => {
    const { inst, bot, target, advance } = setup(context);
    mountInteract(inst);
    target.position.x = 30;
    bot.pathfinder.goto = async () => { throw Error('NoPath'); };
    await assert.rejects(inst.interactWithNPC(2), /不可达/);
    assert.equal(bot.activateEntity.mock.callCount(), 0);
    target.position.x = 2;
    bot.lookAt = () => new Promise(() => {});
    const look = assert.rejects(inst.interactWithNPC(2), /转向超时/);
    await advance(3000);
    await look;
    bot.lookAt = async () => {};
    bot.activateEntity = () => new Promise(() => {});
    const activation = assert.rejects(inst.interactWithNPC(2), /交互超时/);
    await flush();
    await advance(5000);
    await activation;
});

test('钓鱼无实体和身体忙时继续调度，首登不重复抛竿，切世界不收旧线', async context => {
    const { inst, bot, advance } = setup(context);
    mountFishing(inst);
    const entity = bot.entity;
    bot.entity = null;
    inst.setFishing(true);
    await advance(500);
    bot.entity = entity;
    inst.isBodyBusy = () => true;
    await advance(500);
    assert.equal(bot.fish.mock.callCount(), 0);
    inst.isBodyBusy = () => false;
    await advance(500);
    inst.setFishing(true);
    bot.emit('spawn');
    await advance(500);
    assert.equal(bot.fish.mock.callCount(), 1);
    bot.emit('spawn');
    await advance(500);
    assert.equal(bot.fish.mock.callCount(), 2);
    assert.equal(bot.activateItem.mock.callCount(), 0);
    inst.setFishing(false);
    inst.setFishing(false);
    assert.equal(bot.activateItem.mock.callCount(), 1);
});

test('首登监听中先初始化世代再挂载模块，同连接下一次 spawn 立即作废旧操作', async context => {
    const { inst, bot, advance } = setup(context);
    inst._worldEpoch = 0;
    const old = deferred();
    bot.fish.mock.mockImplementationOnce(() => old.promise);
    bot.prependOnceListener('spawn', () => {
        inst._worldEpoch++;
        mountFishing(inst);
        mountInteract(inst);
        inst.setFishing(true);
    });
    bot.emit('spawn');
    await flush();
    assert.equal(inst._worldEpoch, 1);
    assert.equal(bot.fish.mock.callCount(), 1);
    bot.lookAt = () => new Promise(() => {});
    const pending = assert.rejects(inst.interactWithNPC(2), /取消/);
    bot.emit('spawn');
    await pending;
    old.resolve();
    await advance(500);
    assert.equal(inst._worldEpoch, 2);
    assert.equal(inst.getFishingStats().catches, 0);
    assert.equal(bot.fish.mock.callCount(), 2);
    assert.equal(bot.activateEntity.mock.callCount(), 0);
});

test('装备卡住可恢复，停止装备不收线，停止抛竿后迟到完成不写入新统计', async context => {
    const { inst, bot, advance } = setup(context);
    mountFishing(inst);
    const equip = deferred();
    bot.equip = () => equip.promise;
    inst.setFishing(true);
    inst.setFishing(false);
    assert.equal(bot.activateItem.mock.callCount(), 0);
    inst.setFishing(true);
    await advance(8000);
    bot.equip = async () => {};
    const old = deferred();
    bot.fish.mock.mockImplementationOnce(() => old.promise);
    await advance(2000);
    assert.equal(bot.fish.mock.callCount(), 1);
    inst.setFishing(false);
    inst.setFishing(true);
    await flush();
    old.resolve();
    equip.reject(Error('late'));
    await advance(500);
    assert.equal(inst.getFishingStats().catches, 0);
    assert.equal(bot.fish.mock.callCount(), 2);
    bot.heldItem = { name: 'apple' };
    inst.setFishing(false);
    assert.equal(bot.activateItem.mock.callCount(), 1);
});

test('钓鱼超时仅收一次，重试间隔内关闭不再次收线，短暂空背包不误停', async context => {
    const { inst, bot, advance } = setup(context);
    mountFishing(inst);
    bot.inventory.items = () => [];
    inst.setFishing(true);
    await advance(2000);
    bot.inventory.items = () => [rod];
    await advance(2000);
    assert.equal(bot.fish.mock.callCount(), 1);
    await advance(60000);
    inst.setFishing(false);
    await advance(10000);
    assert.equal(bot.fish.mock.callCount(), 1);
    assert.equal(bot.activateItem.mock.callCount(), 1);
});
