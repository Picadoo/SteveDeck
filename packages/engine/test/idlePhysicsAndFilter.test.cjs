'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
    SETTLE_MS,
    canSleepPhysicsNow,
    isNearbyBlockChange,
    attachIdlePhysics,
} = require('../src/instance/idlePhysics');
const {
    shouldDropClientPacket,
    attachPacketFilter,
} = require('../src/utils/packetFilter');

function makeMockBot(overrides = {}) {
    const bot = new EventEmitter();
    bot._client = new EventEmitter();
    bot.physicsEnabled = true;
    bot.controlState = {
        forward: false,
        back: false,
        left: false,
        right: false,
        jump: false,
        sprint: false,
        sneak: false,
    };
    bot.setControlState = (k, v) => { bot.controlState[k] = v; };
    bot.elytraFly = () => {};
    bot.entity = {
        id: 42,
        position: { x: 10.5, y: 64, z: -20.5 },
        velocity: { x: 0, y: -0.0784, z: 0 },
        onGround: true,
        isInWater: false,
        isInLava: false,
        isInWeb: false,
        elytraFlying: false,
    };
    bot.vehicle = null;
    bot.world = {
        getColumn: (cx, cz) => (cx === 0 && cz === 0 ? { loaded: true } : null),
    };
    return Object.assign(bot, overrides);
}

function makeInst(bot, settings = {}) {
    return {
        bot,
        config: { username: 'bot1', settings },
        timers: [],
        cleanupHooks: [],
        _pathfinderLoaded: false,
    };
}

function advanceIntoSleep(inst) {
    const origNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
        inst._evaluateIdlePhysics();
        assert.equal(inst.bot.physicsEnabled, true, '首次采样仅建立静止起点，不得立即休眠');
        fakeNow += SETTLE_MS + 100;
        inst._evaluateIdlePhysics();
        assert.equal(inst.bot.physicsEnabled, false, '连续静止达到阈值后应进入休眠');
        assert.equal(inst._physicsSleeping, true);
    } finally {
        Date.now = origNow;
    }
}

test('canSleepPhysicsNow：各类活动状态一律禁止休眠', () => {
    const bot = makeMockBot();
    const inst = makeInst(bot);
    assert.equal(canSleepPhysicsNow(inst), true);

    // 悬空/水中/有速度/按键/活跃模块/外部 physicsTick 监听/rawMove 均不得休眠
    bot.entity.onGround = false;
    assert.equal(canSleepPhysicsNow(inst), false);
    bot.entity.onGround = true;

    bot.entity.isInWater = true;
    assert.equal(canSleepPhysicsNow(inst), false);
    bot.entity.isInWater = false;

    bot.entity.velocity.x = 0.05;
    assert.equal(canSleepPhysicsNow(inst), false);
    bot.entity.velocity.x = 0;

    bot.controlState.forward = true;
    assert.equal(canSleepPhysicsNow(inst), false);
    bot.controlState.forward = false;

    inst.autoMineTask = { active: true };
    assert.equal(canSleepPhysicsNow(inst), false);
    inst.autoMineTask = { active: false };

    inst._lightWalkActive = true;
    assert.equal(canSleepPhysicsNow(inst), false);
    inst._lightWalkActive = false;

    const tickFn = () => {};
    bot.on('physicsTick', tickFn);
    assert.equal(canSleepPhysicsNow(inst), false, '存在 waitForTicks/自定义 physicsTick 监听时不得休眠');
    bot.removeListener('physicsTick', tickFn);

    // pathfinder 加载后自带 physicsTick 监听（支持动态记录的监听数），无 goal 时允许休眠，有 goal 时禁止休眠
    inst._pathfinderLoaded = true;
    inst._pathfinderPhysicsListeners = 2;
    const tickFn2 = () => {};
    bot.on('physicsTick', tickFn);
    bot.on('physicsTick', tickFn2);
    bot.pathfinder = { goal: null };
    assert.equal(canSleepPhysicsNow(inst), true);
    bot.pathfinder.goal = { x: 1 };
    assert.equal(canSleepPhysicsNow(inst), false);
    bot.pathfinder.goal = null;
    bot.removeListener('physicsTick', tickFn);
    bot.removeListener('physicsTick', tickFn2);
    inst._pathfinderLoaded = false;
    inst._pathfinderPhysicsListeners = undefined;

    // 挖掘或持续使用物品（拉弓/吃东西）期间不得休眠
    bot.targetDigBlock = { name: 'obsidian' };
    assert.equal(canSleepPhysicsNow(inst), false);
    bot.targetDigBlock = null;
    bot.usingHeldItem = true;
    assert.equal(canSleepPhysicsNow(inst), false);
    bot.usingHeldItem = false;

    inst._rawTimer = 123;
    assert.equal(canSleepPhysicsNow(inst), false);
});

test('idlePhysics：静止 3s 休眠，且按键/击退/爆炸/传送/脚下方块变化/waitForTicks 全部 0ms 唤醒', () => {
    const bot = makeMockBot();
    const inst = makeInst(bot);
    const detach = attachIdlePhysics(inst);

    // 1. 按键唤醒
    advanceIntoSleep(inst);
    bot.setControlState('jump', true);
    assert.equal(bot.physicsEnabled, true, 'setControlState(true) 必须 0ms 唤醒');
    assert.equal(inst._physicsSleeping, false);
    bot.setControlState('jump', false);

    // 2. 自身击退唤醒（他者击退不误唤醒）
    advanceIntoSleep(inst);
    bot._client.emit('entity_velocity', { entityId: 999 });
    assert.equal(bot.physicsEnabled, false, '其他实体的速度包不应唤醒自身');
    bot._client.emit('entity_velocity', { entityId: 42 });
    assert.equal(bot.physicsEnabled, true, '自身击退必须 0ms 唤醒');

    // 3. 爆炸唤醒（在 physics.js 之前生效）
    advanceIntoSleep(inst);
    let enabledDuringExplosion = false;
    bot._client.on('explosion', () => { enabledDuringExplosion = bot.physicsEnabled; });
    bot._client.emit('explosion', {});
    assert.equal(enabledDuringExplosion, true, '爆炸触发时 physicsEnabled 必须已在 physics.js 之前恢复为 true');

    // 4. 服务器传送唤醒
    advanceIntoSleep(inst);
    bot._client.emit('position', { x: 100, y: 70, z: 100 });
    assert.equal(bot.physicsEnabled, true, '服务器 position 传送包必须 0ms 唤醒');

    // 5. 脚下附近方块变化唤醒（远处方块变化不误唤醒）
    advanceIntoSleep(inst);
    bot._client.emit('block_change', { location: { x: 50, y: 64, z: 50 } });
    assert.equal(bot.physicsEnabled, false, '远处方块更新不应唤醒');
    bot._client.emit('block_change', { location: { x: 10, y: 63, z: -21 } });
    assert.equal(bot.physicsEnabled, true, '脚下方块被挖空/变化必须 0ms 唤醒');

    // 6. 新注册 physicsTick（如 bot.waitForTicks）唤醒
    advanceIntoSleep(inst);
    const waiter = () => {};
    bot.on('physicsTick', waiter);
    assert.equal(bot.physicsEnabled, true, '注册 physicsTick 监听（如 waitForTicks）必须 0ms 唤醒');
    bot.removeListener('physicsTick', waiter);

    // 7. 上载具（mount）唤醒
    advanceIntoSleep(inst);
    bot.emit('mount');
    assert.equal(bot.physicsEnabled, true, '上载具 mount 必须 0ms 唤醒');

    detach();
});

test('isNearbyBlockChange：精确覆盖脚下与周身 1 格范围', () => {
    const pos = { x: 10.5, y: 64.0, z: -20.5 }; // floor: (10, 64, -21)
    assert.equal(isNearbyBlockChange(pos, { x: 10, y: 63, z: -21 }), true);
    assert.equal(isNearbyBlockChange(pos, { x: 11, y: 66, z: -20 }), true);
    assert.equal(isNearbyBlockChange(pos, { x: 13, y: 64, z: -21 }), false);
    assert.equal(isNearbyBlockChange(pos, { x: 10, y: 60, z: -21 }), false);
});

test('packetFilter：常规号只拦截未加载区块的孤立 update_light，放行全部实体与区块包', () => {
    const bot = makeMockBot();
    const inst = makeInst(bot, { lite: false });
    assert.equal(shouldDropClientPacket(inst, 'update_light', { chunkX: 0, chunkZ: 0 }), false, '已加载区块的 update_light 放行');
    assert.equal(shouldDropClientPacket(inst, 'update_light', { chunkX: 9, chunkZ: 9 }), true, '未加载区块的孤立 update_light 拦截防幽灵块');
    inst._viewerPort = 8801;
    assert.equal(shouldDropClientPacket(inst, 'update_light', { chunkX: 9, chunkZ: 9 }), false, '3D 视角开启时放行 update_light（兼容 1.14-1.17 先光照后区块）');
    inst._viewerPort = null;
    assert.equal(shouldDropClientPacket(inst, 'rel_entity_move', { entityId: 99 }), false, '常规号不拦截他者实体包');
    assert.equal(shouldDropClientPacket(inst, 'map_chunk', { x: 9, z: 9 }), false, '绝不主动丢弃 map_chunk');
});

test('packetFilter：原始包、心跳与自定义事件完整转发，动态切换 lite 不影响监听器和返回值', () => {
    const bot = makeMockBot();
    const inst = makeInst(bot, { lite: true });
    const client = bot._client;
    const original = client.emit;
    const detach = attachPacketFilter(inst);
    const meta = { name: 'rel_entity_move' };
    const data = { entityId: 99 };
    const buffer = Buffer.from([1, 2]);
    for (const [event, ...args] of [
        ['packet', data, meta, buffer, buffer], ['raw', buffer, meta], ['raw.rel_entity_move', buffer, meta],
        ['keep_alive', { keepAliveId: 1 }], [Symbol('custom')], ['other', null, 1, 2, 3, 4, 5],
    ]) {
        let called = false;
        client.once(event, function (...received) {
            called = true;
            assert.equal(this, client);
            assert.equal(received.length, args.length);
            for (let index = 0; index < args.length; index++) assert.equal(received[index], args[index]);
        });
        assert.equal(client.emit(event, ...args), true);
        assert.equal(called, true);
        assert.equal(client.emit(event, ...args), false);
    }
    client.once('rel_entity_move', () => {});
    assert.equal(client.emit(meta.name, data, meta), false);
    inst.config.settings.lite = false;
    assert.equal(client.emit(meta.name, data, meta), true);
    detach();
    assert.equal(client.emit, original);
});

test('packetFilter：旧清理函数不撤销新过滤器，后挂载的 emit 包装继续工作', () => {
    const bot = makeMockBot();
    const client = bot._client;
    const instance = makeInst(bot, { lite: true });
    const first = attachPacketFilter(instance);
    first();
    const second = attachPacketFilter(instance);
    let delivered = 0;
    client.on('world_particles', () => delivered++);
    first();
    assert.equal(client.emit('world_particles', {}), false);
    const filtered = client.emit;
    const wrapped = function (...args) { return filtered.apply(this, args); };
    client.emit = wrapped;
    second();
    second();
    assert.equal(client.emit, wrapped);
    assert.equal(client.emit('world_particles', {}), true);
    const next = makeInst(bot, { lite: false });
    const third = attachPacketFilter(next);
    second();
    assert.equal(client.emit('world_particles', {}), true);
    next.config.settings.lite = true;
    assert.equal(client.emit('world_particles', {}), false);
    assert.equal(delivered, 2);
    third();
    assert.equal(client.emit, wrapped);
});

test('packetFilter：lite 假人过滤高频他者实体包（含 metadata/velocity），保留自身包，且开启 3D 视角时自动放行', () => {
    const bot = makeMockBot();
    const inst = makeInst(bot, { lite: true });
    const received = [];
    bot._client.on('rel_entity_move', (p) => received.push(['move', p.entityId]));
    bot._client.on('entity_velocity', (p) => received.push(['vel', p.entityId]));
    bot._client.on('entity_metadata', (p) => received.push(['meta', p.entityId]));
    bot._client.on('world_particles', () => received.push(['particle']));
    bot._client.on('update_light', () => received.push(['light']));

    const detach = attachPacketFilter(inst);

    // 未开 3D 视角：他者移动/元数据/速度、粒子、光照全部被丢弃；自身移动与击退放行
    bot._client.emit('rel_entity_move', { entityId: 99 });
    bot._client.emit('entity_metadata', { entityId: 99 });
    bot._client.emit('entity_velocity', { entityId: 99 });
    bot._client.emit('rel_entity_move', { entityId: 42 });
    bot._client.emit('entity_velocity', { entityId: 42 });
    bot._client.emit('entity_metadata', { entityId: 42 });
    bot._client.emit('world_particles', {});
    bot._client.emit('update_light', { chunkX: 0, chunkZ: 0 });
    assert.deepEqual(received, [['move', 42], ['vel', 42], ['meta', 42]]);

    // 打开 3D 视角后自动放行他者实体移动与光照
    inst._viewerPort = 8800;
    bot._client.emit('rel_entity_move', { entityId: 99 });
    bot._client.emit('update_light', { chunkX: 9, chunkZ: 9 });
    assert.deepEqual(received, [['move', 42], ['vel', 42], ['meta', 42], ['move', 99], ['light']]);

    detach();
    inst._viewerPort = null;
    // 卸载后恢复原始 emit
    bot._client.emit('world_particles', {});
    assert.equal(received.length, 6);
});
