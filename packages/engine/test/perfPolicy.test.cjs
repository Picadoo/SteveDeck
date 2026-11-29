'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
    resolveViewDistance,
    effectiveChunkRadius,
    disabledMineflayerPlugins,
    pruneDistantChunks,
    unloadAllChunks,
} = require('../src/utils/perfPolicy');
const BotInstance = require('../src/BotInstance');
const mountCombat = require('../src/modules/combat');
const mountScriptEngine = require('../src/modules/script_engine');

test('resolveViewDistance：默认收敛视距并尊重显式配置', () => {
    assert.equal(resolveViewDistance({}, {}), 4);
    assert.equal(resolveViewDistance({}, { MCBOT_LOW_MEMORY: '1' }), 3);
    assert.equal(resolveViewDistance({ lite: true }, {}), 2);
    assert.equal(resolveViewDistance({ lite: true }, { MCBOT_LOW_MEMORY: '1' }), 2);
    assert.equal(resolveViewDistance({ viewDistance: 6 }, {}), 6);
    assert.equal(resolveViewDistance({ viewDistance: 'short' }, {}), 'short');
});

test('effectiveChunkRadius：正确换算数字与命名视距', () => {
    assert.equal(effectiveChunkRadius(2), 2);
    assert.equal(effectiveChunkRadius(4), 4);
    assert.equal(effectiveChunkRadius('tiny'), 6);
    assert.equal(effectiveChunkRadius('short'), 8);
    assert.equal(effectiveChunkRadius('normal'), 10);
    assert.equal(effectiveChunkRadius('far'), 12);
});

test('disabledMineflayerPlugins：默认禁 particle/sound，lite 禁用更多闲置插件', () => {
    const normal = disabledMineflayerPlugins({});
    assert.equal(normal.particle, false);
    assert.equal(normal.sound, false);
    assert.equal(normal.fishing, undefined);

    const lite = disabledMineflayerPlugins({ lite: true });
    assert.equal(lite.particle, false);
    assert.equal(lite.sound, false);
    assert.equal(lite.fishing, false);
    assert.equal(lite.scoreboard, false);
    // 假人保留的核心插件不得被禁用
    assert.equal(lite.blocks, undefined);
    assert.equal(lite.physics, undefined);
    assert.equal(lite.inventory, undefined);
});

test('pruneDistantChunks 与 unloadAllChunks：裁剪远距残留区块并释放内存', () => {
    const columns = {
        '0,0': {},
        '2,-1': {},
        '10,0': {},
        '-9,8': {},
    };
    const unloaded = [];
    const bot = {
        entity: { position: { x: 8, y: 64, z: 8 } }, // chunk (0,0)
        world: {
            async: { columns },
            unloadColumn(x, z) {
                delete columns[`${x},${z}`];
                unloaded.push(`${x},${z}`);
            },
        },
    };

    const pruned = pruneDistantChunks(bot, 5);
    assert.equal(pruned, 2);
    assert.deepEqual(Object.keys(columns).sort(), ['0,0', '2,-1']);

    const rest = unloadAllChunks(bot);
    assert.equal(rest, 2);
    assert.equal(Object.keys(columns).length, 0);
    assert.equal(unloaded.length, 4);
});

test('BotInstance.cleanup：触发 mineflayer 内部 end 清理且不重入 handleReconnect', () => {
    const bot = new EventEmitter();
    const client = new EventEmitter();
    bot._client = client;
    let internalPhysicsCleaned = 0;
    let reconnectCalled = 0;
    let quitCalled = 0;
    const columns = { '0,0': {}, '1,1': {} };

    // 模拟 mineflayer physics.js 在内部挂的 'end' 清理钩子
    bot.on('end', () => { internalPhysicsCleaned++; });
    bot.quit = () => { quitCalled++; };
    bot.world = {
        async: { columns },
        unloadColumn(x, z) { delete columns[`${x},${z}`]; },
    };
    bot.entities = { 1: { id: 1 } };
    bot.players = { steve: {} };

    // 绕过构造函数自动 init()，直接测试 setupEvents + cleanup
    const inst = Object.create(BotInstance.prototype);
    inst.config = { username: 'tester', ownerId: 'u1', settings: {} };
    inst._room = 'user:u1';
    inst.io = { to: () => ({ to: () => ({ emit: () => {} }) }) };
    inst.bot = bot;
    inst.timers = [];
    inst.cleanupHooks = [];
    inst.handleReconnect = () => { reconnectCalled++; };

    inst.setupEvents();
    inst.cleanup();

    assert.equal(quitCalled, 1);
    assert.equal(internalPhysicsCleaned, 1, 'mineflayer 内部 end 清理回调必须被触发以清除 20Hz 物理定时器');
    assert.equal(reconnectCalled, 0, 'cleanup 必须先摘除自身 onEnd，避免触发重连');
    assert.equal(Object.keys(columns).length, 0, 'cleanup 应显式卸载全部世界区块');
    assert.equal(bot.listenerCount('end'), 0);
    assert.equal(client.listenerCount('error'), 1, 'client 应留兜底 error 监听防残余包崩溃');
});

test('combat 模块：关闭时零常驻定时器，开启/关闭/重赋值动态启停', () => {
    const bot = new EventEmitter();
    bot._client = new EventEmitter();
    const inst = {
        bot,
        config: { username: 'fighter', ownerId: 'u1' },
        combatConfig: { enabled: false, range: 4.5, maxTargets: 2, antiKb: true, attackPlayers: false, attackMobs: true },
        timers: [],
        cleanupHooks: [],
    };
    mountCombat(inst);
    assert.equal(inst.timers.length, 0, '未开启战斗时不应创建 400ms 定时器');

    inst.combatConfig.enabled = true;
    assert.equal(inst.timers.length, 1, '开启战斗后应启动定时器');

    inst.combatConfig = { ...inst.combatConfig, range: 5, enabled: false };
    assert.equal(inst.timers.length, 0, '关闭战斗后应立即清理定时器');

    for (const hook of inst.cleanupHooks) hook();
});

test('script_engine 模块：无自动触发器时不挂 2s 轮询定时器，有触发器时按需启动', () => {
    const bot = new EventEmitter();
    const inst = {
        bot,
        config: { username: 'scripter', ownerId: 'u1' },
        _room: 'user:u1',
        io: { to: () => ({ to: () => ({ emit: () => {} }) }) },
        uiLog: () => {},
        timers: [],
        cleanupHooks: [],
    };
    mountScriptEngine(inst);
    assert.equal(inst._triggerTimer, null, '空脚本库不应挂触发器轮询定时器');

    inst.saveScript({ name: 'manual_only', trigger: { type: 'manual' }, steps: [] }, true);
    assert.equal(inst._triggerTimer, null, '仅手动脚本时仍不挂轮询定时器');

    inst.saveScript({ name: 'auto_hp', trigger: { type: 'health_below', value: 10 }, steps: [] }, true);
    assert.notEqual(inst._triggerTimer, null, '保存自动触发脚本后应启动轮询定时器');

    inst.deleteScript('auto_hp');
    assert.equal(inst._triggerTimer, null, '删除最后一个自动触发脚本后应停止轮询定时器');

    for (const hook of inst.cleanupHooks) hook();
});
