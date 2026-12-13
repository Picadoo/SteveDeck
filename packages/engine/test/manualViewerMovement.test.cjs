'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { performance } = require('node:perf_hooks');
const { Vec3 } = require('vec3');
const { pathfinder } = require('mineflayer-pathfinder');
const BotInstance = require('../src/BotInstance');
const { attachIdlePhysics, canSleepPhysicsNow } = require('../src/instance/idlePhysics');
const {
    attachServerViewDistance,
    computeChunkPruneLimit,
    pruneDistantChunks,
    resolveViewDistance,
} = require('../src/utils/perfPolicy');

const fromMineflayer = createRequire(require.resolve('mineflayer'));

function makeInstance(context, version = '1.20.4') {
    const registry = fromMineflayer('prismarine-registry')(version);
    const writes = [];
    const client = Object.assign(new EventEmitter(), {
        registerChannel() {},
        writeChannel() {},
        write(name, packet) { writes.push([name, { ...packet }]); },
    });
    const bot = Object.assign(new EventEmitter(), {
        version, registry, supportFeature: registry.supportFeature, _client: client,
        inventory: { slots: [] }, isAlive: true,
        entity: {
            position: new Vec3(1, 64, 8.5), velocity: new Vec3(0, 0, 0),
            onGround: true, effects: {}, attributes: {},
        },
    });
    require('mineflayer/lib/plugins/game')(bot, {});
    require('mineflayer/lib/plugins/blocks')(bot, { version });
    require('mineflayer/lib/plugins/settings')(bot, { viewDistance: 4 });
    client.emit('login', version === '1.12.2' ? { dimension: 0, gameMode: 0 } : { ...registry.loginPacket, viewDistance: 8 });
    require('mineflayer/lib/plugins/physics')(bot, {});
    writes.length = 0;
    const inst = Object.assign(Object.create(BotInstance.prototype), {
        bot, config: { settings: {} }, timers: [], cleanupHooks: [],
        _viewDistanceRadius: 4, _configuredViewDistance: 4, _appliedViewDistance: 4,
    });
    context.after(() => {
        for (const cleanup of inst.cleanupHooks) cleanup();
        bot.emit('end');
    });
    return { inst, bot, client, writes };
}

function groundColumn(bot) {
    const Chunk = fromMineflayer('prismarine-chunk')(bot.registry);
    const column = new Chunk({ minY: bot.game.minY, worldHeight: bot.game.height });
    for (let offset = 0; offset < 16; offset++) {
        column.setBlockStateId(new Vec3(offset, 63, 8), bot.registry.blocksByName.stone.defaultState);
    }
    return column;
}

function runPhysics(bot, steps, prune) {
    const originalInterval = global.setInterval;
    const originalNow = Object.getOwnPropertyDescriptor(performance, 'now');
    let now = 1000;
    let tick;
    try {
        Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
        global.setInterval = (callback, interval) => {
            assert.equal(interval, 50);
            tick = callback;
        };
        bot.emit('login');
        global.setInterval = originalInterval;
        bot._client.emit('position', { x: 1, y: 64, z: 8.5, yaw: -90, pitch: 0, flags: 0, teleportId: 1 });
        for (let step = 0; step < steps; step++) {
            if (step % 600 === 0) prune(now);
            now += 50;
            tick();
        }
    } finally {
        global.setInterval = originalInterval;
        if (originalNow) Object.defineProperty(performance, 'now', originalNow);
        else delete performance.now;
    }
}

test('已加载寻路插件时，手动接管只清一次目标，后续增量输入保留仍按住的键', context => {
    const { inst, bot } = makeInstance(context);
    pathfinder(bot);
    inst._pathfinderLoaded = true;
    bot.pathfinder.setGoal({ x: 10 });
    bot.setControlState('back', true);
    const change = (key, state) => {
        inst.clearPathfinderGoal();
        bot.setControlState(key, state);
    };
    change('forward', true);
    assert.equal(bot.pathfinder.goal, null);
    assert.equal(bot.controlState.back, false);
    change('sprint', true);
    change('jump', true);
    change('jump', false);
    assert.equal(bot.controlState.forward, true);
    assert.equal(bot.controlState.sprint, true);
    change('forward', false);
    assert.equal(bot.controlState.forward, false);
    assert.equal(bot.controlState.sprint, true);
});

test('3D 连续跑图只增量下发 map_chunk，多轮裁剪后 Mineflayer 物理与位置包仍持续推进', context => {
    const { inst, bot, client, writes } = makeInstance(context);
    Object.assign(inst, { _viewerActive: true, _viewerDistance: 3, _manualControlActive: true });
    const radius = bot.game.serverViewDistance;
    assert.equal(radius, 8);
    const chunkData = groundColumn(bot).dump();
    for (let index = -radius; index <= radius; index++) client.emit('map_chunk', { x: index, z: 0, chunkData });
    client.emit('map_chunk', { x: -30, z: 0, chunkData });
    let center = 0;
    bot.on('move', () => {
        if (Math.floor(bot.entity.position.x / 16) === center) return;
        client.emit('unload_chunk', { chunkX: center - radius, chunkZ: 0 });
        center++;
        client.emit('map_chunk', { x: center + radius, z: 0, chunkData });
    });
    bot.setControlState('forward', true);
    bot.setControlState('sprint', true);
    runPhysics(bot, 1800, now => {
        pruneDistantChunks(bot, computeChunkPruneLimit(inst, now, {}).limit);
    });
    assert.equal(bot.world.getColumn(-30, 0), undefined);
    assert.ok(bot.entity.position.x > 490, `停止在 x=${bot.entity.position.x}`);
    assert.equal(bot.entity.position.y, 64);
    assert.ok(writes.some(([name, packet]) => name === 'position' && packet.x > 490));
    assert.ok(!writes.some(([name]) => name === 'settings'));
    assert.equal(Object.keys(bot.world.async.columns).length, 2 * radius + 1);
    assert.equal(bot.blockAt(new Vec3(112, 63, 8)), null);
});

test('1.12.2 无服务端视距字段，负坐标连续区块可用，孤立残留仍被回收', context => {
    const { inst, bot, client } = makeInstance(context, '1.12.2');
    assert.equal(bot.game.serverViewDistance, undefined);
    bot.entity.position.set(-0.5, 64, -7.5);
    bot.setControlState('forward', true);
    inst._chunkIdleSince = 1;
    const column = groundColumn(bot);
    const packet = { z: -1, bitMap: column.getMask(), groundUp: true, chunkData: column.dump() };
    for (let index = -1; index >= -9; index--) client.emit('map_chunk', { ...packet, x: index });
    client.emit('map_chunk', { ...packet, x: -20 });
    const plan = computeChunkPruneLimit(inst, 90_000, {});
    assert.equal(plan.idle, false);
    assert.equal(pruneDistantChunks(bot, plan.limit), 1);
    assert.equal(bot.blockAt(new Vec3(-144, 63, -8)).name, 'stone');
    assert.equal(bot.world.getColumn(-20, -1), undefined);
});

test('旧服 getColumn 抛错不打断定时裁剪，保留已确认的范围，下一轮重新探测', () => {
    const columns = { '0,0': {}, '7,0': {}, '20,0': {} };
    let failAt = 8;
    const world = {
        async: { columns },
        getColumn(chunkX, chunkZ) {
            if (chunkX === failAt) throw new Error('column unavailable');
            return chunkZ === 0 && chunkX > 0 && chunkX <= 9 ? {} : null;
        },
        unloadColumn(chunkX, chunkZ) { delete columns[`${chunkX},${chunkZ}`]; },
    };
    const bot = { world, entity: { position: new Vec3(1, 64, 8) } };
    const inst = { bot, _viewerActive: true, _viewerDistance: 3, _viewDistanceRadius: 4 };
    const prune = now => {
        const plan = computeChunkPruneLimit(inst, now, {});
        pruneDistantChunks(bot, plan.limit);
        return plan.limit;
    };
    assert.equal(prune(30_000), 7);
    assert.deepEqual(Object.keys(columns), ['0,0', '7,0']);
    failAt = 1;
    assert.equal(prune(60_000), 6);
    failAt = null;
    assert.equal(prune(90_000), 9);
    Object.defineProperty(world, 'getColumn', { get() { throw new Error('world unavailable'); } });
    assert.equal(prune(120_000), 6);
});

test('手动操作期间尊重动态服务端视距，保留 viewer 范围，挂机后恢复半径 2', context => {
    const { inst, bot, client, writes } = makeInstance(context);
    inst.config.settings.lite = true;
    inst._viewDistanceRadius = resolveViewDistance(inst.config.settings, {});
    inst._manualControlActive = true;
    inst._chunkIdleSince = 1;
    assert.equal(computeChunkPruneLimit(inst, 90_000, {}).idle, false);
    assert.equal(canSleepPhysicsNow(inst), false);
    attachServerViewDistance(inst);
    const plan = (env = {}) => computeChunkPruneLimit(inst, 90_000, env);
    client.emit('update_view_distance', { viewDistance: 10 });
    assert.ok(plan().limit >= 10);
    client.emit('update_view_distance', { viewDistance: 99999 });
    assert.ok(plan().limit <= 32);
    client.emit('update_view_distance', { viewDistance: 3 });
    assert.ok(plan().limit < 10);
    inst._viewerActive = true;
    inst._viewerDistance = 7;
    assert.ok(plan({ MCBOT_DISABLE_IDLE_CHUNK_PRUNE: '1' }).limit >= 7);
    inst.config.settings.keepChunks = true;
    assert.ok(plan().limit >= 7);
    inst.config.settings.keepChunks = false;
    inst._viewerActive = false;
    inst._manualControlActive = false;
    assert.deepEqual(plan(), { limit: 2, idle: true, targetViewDistance: 2 });
    assert.equal(canSleepPhysicsNow(inst), true);
    assert.equal(writes.length, 0);
    for (const cleanup of inst.cleanupHooks.splice(0)) cleanup();
    assert.equal(client.listenerCount('update_view_distance'), 0);
    assert.equal(bot.physicsEnabled, true);
});

test('首个手动输入同步唤醒并恢复基础视距，重复输入不重发，过期的 viewer 距离不生效', context => {
    const { inst, bot, writes } = makeInstance(context);
    Object.assign(inst, {
        _viewerActive: false, _viewerDistance: 7, _chunkIdleSince: 1,
        _chunkRetentionShrunk: true, _appliedViewDistance: 2,
    });
    bot.settings.viewDistance = 2;
    attachIdlePhysics(inst);
    const originalNow = Date.now;
    try {
        Date.now = () => 1000;
        inst._evaluateIdlePhysics();
        Date.now = () => 5000;
        inst._evaluateIdlePhysics();
    } finally {
        Date.now = originalNow;
    }
    assert.equal(bot.physicsEnabled, false);
    inst._manualControlActive = true;
    bot.setControlState('forward', true);
    bot.setControlState('forward', true);
    assert.equal(bot.physicsEnabled, true);
    assert.equal(inst._chunkRetentionShrunk, false);
    assert.equal(inst._chunkIdleSince, 0);
    assert.deepEqual(writes.map(([name, packet]) => [name, packet.viewDistance]), [['settings', 4]]);
});

test('关闭物理休眠时保留手动视距恢复，松键后按原策略裁剪，不触发寻路懒加载', context => {
    const { inst, bot, writes } = makeInstance(context);
    Object.defineProperty(bot, 'pathfinder', { get() { assert.fail('不应加载 pathfinder'); } });
    const original = bot.setControlState;
    const previous = process.env.MCBOT_DISABLE_IDLE_PHYSICS;
    try {
        process.env.MCBOT_DISABLE_IDLE_PHYSICS = '1';
        attachIdlePhysics(inst);
    } finally {
        if (previous === undefined) delete process.env.MCBOT_DISABLE_IDLE_PHYSICS;
        else process.env.MCBOT_DISABLE_IDLE_PHYSICS = previous;
    }
    assert.equal(inst.timers.length, 0);
    Object.assign(inst, { _chunkRetentionShrunk: true, _appliedViewDistance: 2, _manualControlActive: true });
    inst.clearPathfinderGoal();
    bot.setControlState('forward', true);
    assert.deepEqual(writes.map(([, packet]) => packet.viewDistance), [4]);
    inst._manualControlActive = false;
    bot.setControlState('forward', false);
    inst._chunkIdleSince = 1000;
    assert.equal(computeChunkPruneLimit(inst, 60_999, {}).idle, false);
    assert.equal(computeChunkPruneLimit(inst, 61_000, {}).limit, 2);
    for (const cleanup of inst.cleanupHooks.splice(0)) cleanup();
    assert.equal(bot.setControlState, original);
});

test('1.12.2 空闲恢复时一列晚到，裁剪不能卸载已补发的连续远列', context => {
    const { inst, bot, client, writes } = makeInstance(context, '1.12.2');
    attachIdlePhysics(inst);
    const column = groundColumn(bot);
    const packet = { z: 0, bitMap: column.getMask(), groundUp: true, chunkData: column.dump() };
    const load = chunkX => client.emit('map_chunk', { ...packet, x: chunkX });
    for (let index = 0; index <= 8; index++) load(index);
    inst._chunkIdleSince = 1000;
    const idle = computeChunkPruneLimit(inst, 61_000, {});
    inst.applyClientViewDistance(idle.targetViewDistance);
    inst._chunkRetentionShrunk = true;
    for (let index = 3; index <= 8; index++) client.emit('unload_chunk', { chunkX: index, chunkZ: 0 });
    assert.equal(Object.keys(bot.world.async.columns).length, 3);

    inst._manualControlActive = true;
    bot.setControlState('forward', true);
    for (const index of [3, 5, 6, 7, 8, 10]) load(index);
    pruneDistantChunks(bot, computeChunkPruneLimit(inst, 91_000, {}).limit);
    assert.equal(bot.world.getColumn(10, 0), undefined);
    load(4);
    runPhysics(bot, 600, () => {});
    assert.ok(bot.entity.position.x > 128, `停止在 x=${bot.entity.position.x}`);
    assert.equal(bot.entity.position.y, 64);
    assert.ok(writes.some(([name, data]) => name === 'position' && data.x > 128));
    assert.deepEqual(writes.filter(([name]) => name === 'settings').map(([, data]) => data.viewDistance), [2, 4]);
});

test('旧服缺口外只有孤立列时不扩大保留半径', () => {
    const bot = {
        entity: { position: new Vec3(0, 64, 0) },
        world: { getColumn: (chunkX, chunkZ) => chunkZ === 0 && chunkX > 0 && (chunkX <= 6 || chunkX === 8) },
    };
    assert.equal(computeChunkPruneLimit({ bot, _manualControlActive: true }, 30_000, {}).limit, 6);
});

for (const resend of [false, true]) {
    test(`1.12.2 恢复移动后只增量发送外圈，${resend ? '松键时裁剪后继续跑图' : '不补发旧列仍能跨区'}`, context => {
        const { inst, bot, client, writes } = makeInstance(context, '1.12.2');
        attachIdlePhysics(inst);
        const column = groundColumn(bot);
        const packet = { z: 0, bitMap: column.getMask(), groundUp: true, chunkData: column.dump() };
        const load = chunkX => client.emit('map_chunk', { ...packet, x: chunkX });
        const unload = chunkX => client.emit('unload_chunk', { chunkX, chunkZ: 0 });
        const control = active => {
            inst._manualControlActive = active;
            bot.setControlState('forward', active);
        };
        for (let index = -8; index <= 8; index++) load(index);
        load(30);
        inst._chunkIdleSince = 1000;
        const idle = computeChunkPruneLimit(inst, 61_000, {});
        inst.applyClientViewDistance(idle.targetViewDistance);
        inst._chunkRetentionShrunk = true;
        pruneDistantChunks(bot, idle.limit);
        assert.equal(bot.world.getColumn(30, 0), undefined);
        if (resend) {
            for (let index = 3; index <= 8; index++) {
                unload(index);
                unload(-index);
            }
            assert.equal(Object.keys(bot.world.async.columns).length, 5);
        }
        control(true);
        if (resend) {
            for (let index = 3; index <= 8; index++) load(index);
            control(false);
            inst._chunkIdleSince = 91_000;
            pruneDistantChunks(bot, computeChunkPruneLimit(inst, 91_000, {}).limit);
            control(true);
        }
        let center = 0;
        bot.on('move', () => {
            const next = Math.floor(bot.entity.position.x / 16);
            while (center < next) {
                unload(center - 8);
                center++;
                load(center + 8);
            }
        });
        runPhysics(bot, 800, now => pruneDistantChunks(bot, computeChunkPruneLimit(inst, now, {}).limit));
        assert.ok(bot.entity.position.x > 170, `停止在 x=${bot.entity.position.x}`);
        assert.equal(bot.entity.position.y, 64);
        assert.deepEqual(writes.filter(([name]) => name === 'settings').map(([, data]) => data.viewDistance), [2, 4]);
        assert.equal(Object.keys(bot.world.async.columns).length, 17);
    });
}

test('切世界在 respawn 即释放手动输入，等候 update_health 时不沿旧方向发位置包', context => {
    const { inst, bot, client, writes } = makeInstance(context);
    require('mineflayer/lib/plugins/health')(bot, {});
    inst.setupEvents();
    inst.cleanupHooks.push(() => inst._detachCoreEvents());
    client.emit('update_health', { health: 20 });
    attachIdlePhysics(inst);
    const loadGround = () => client.emit('map_chunk', { x: 0, z: 0, chunkData: groundColumn(bot).dump() });
    loadGround();
    inst._manualControlActive = true;
    inst._manualControlStates = new Map([['a', new Set(['forward'])]]);
    bot.setControlState('forward', true);
    let ticks = 0;
    const switchWorld = () => {
        if (++ticks !== 3) return;
        assert.equal(bot.controlState.forward, true);
        inst._manualControlStates.set('b', new Set(['jump']));
        bot.setControlState('jump', true);
        client.emit('respawn', { dimension: 'minecraft:the_nether', worldName: 'minecraft:the_nether', gamemode: 0 });
        loadGround();
        client.emit('position', { x: 1, y: 64, z: 8.5, yaw: -90, pitch: 0, flags: 0, teleportId: 2 });
        writes.length = 0;
    };
    bot.on('physicsTick', switchWorld);
    runPhysics(bot, 13, () => {});
    bot.removeListener('physicsTick', switchWorld);
    assert.equal(ticks, 13);
    assert.equal(bot.entity.position.x, 1);
    assert.ok(!writes.some(([name, data]) => name === 'position' && data.x !== 1));
    assert.equal(inst._manualControlStates.size, 0);
    assert.equal(inst._manualControlActive, false);
    assert.equal(bot.controlState.forward, false);
    assert.equal(bot.controlState.jump, false);
    client.emit('update_health', { health: 20 });
    assert.equal(canSleepPhysicsNow(inst), true);
});

test('禁用物理休眠时切世界也停止 rawMove，卸载后解绑且不干预非手动按键', context => {
    const { inst, bot } = makeInstance(context);
    const listeners = bot.listenerCount('respawn');
    const previous = process.env.MCBOT_DISABLE_IDLE_PHYSICS;
    try {
        process.env.MCBOT_DISABLE_IDLE_PHYSICS = '1';
        attachIdlePhysics(inst);
    } finally {
        if (previous === undefined) delete process.env.MCBOT_DISABLE_IDLE_PHYSICS;
        else process.env.MCBOT_DISABLE_IDLE_PHYSICS = previous;
    }
    Object.assign(inst, { _manualControlActive: true, _rawTimer: {}, _rawPhysicsEnabled: true, _raw: { forward: true } });
    bot.physicsEnabled = false;
    bot.emit('respawn');
    assert.equal(inst._rawTimer, null);
    assert.equal(inst._raw, null);
    assert.equal(bot.physicsEnabled, true);
    bot.setControlState('left', true);
    bot.emit('respawn');
    assert.equal(bot.controlState.left, true);
    for (const cleanup of inst.cleanupHooks.splice(0)) cleanup();
    assert.equal(bot.listenerCount('respawn'), listeners);
});
