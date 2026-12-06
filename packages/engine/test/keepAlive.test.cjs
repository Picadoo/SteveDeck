const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const attachAntiAfk = require('../src/modules/anti_afk');
const BotInstance = require('../src/BotInstance');
const logger = require('../src/utils/logger');

function makeMockBotInst(settings = {}) {
    const bot = new EventEmitter();
    bot._client = new EventEmitter();
    bot.entity = { position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0 };
    bot.controlState = {};
    bot.setControlState = (k, v) => {
        bot.controlState[k] = v;
    };
    bot.look = async () => {};
    bot.swingArm = () => {};
    bot.chat = () => {};
    bot.quit = () => {};

    const inst = Object.create(BotInstance.prototype);
    inst.config = { id: 'b1', username: 'AfkTester', host: '127.0.0.1', ownerId: 'u1', settings };
    inst._room = 'user:u1';
    inst.io = { to: () => ({ to: () => ({ emit: () => {} }) }) };
    inst.bot = bot;
    inst.timers = [];
    inst.cleanupHooks = [];
    inst._epoch = 1;
    inst._hasSpawned = false;
    inst.destroyed = false;
    inst.isExplicitlyQuitting = false;
    inst.reconnectAttempts = 3;
    inst.reconnectBackoff = 8;
    inst.isBodyBusy = () => false;
    return { bot, inst };
}

test('anti_afk：普通模式默认关闭不启定时器；lite 默认开启且支持热开关与任务让位', () => {
    const normal = makeMockBotInst({ lite: false });
    attachAntiAfk(normal.inst);
    assert.equal(typeof normal.inst.setAntiAfk, 'function');

    // 支持热开启/热关闭且清理释放全部按键状态
    normal.bot.controlState.jump = true;
    normal.inst.setAntiAfk(true);
    normal.inst.setAntiAfk(false);
    assert.equal(normal.bot.controlState.jump, false);
    for (const h of normal.inst.cleanupHooks) h();

    const lite = makeMockBotInst({ lite: true });
    attachAntiAfk(lite.inst);
    for (const h of lite.inst.cleanupHooks) h();
    assert.equal(lite.inst.setAntiAfk, undefined);

    const liteDisabled = makeMockBotInst({ lite: true, antiAfk: false });
    attachAntiAfk(liteDisabled.inst);
    for (const h of liteDisabled.inst.cleanupHooks) h();
});

test('events：进服(spawn)前发生错误且未触发 end 时，兜底自动触发重连', async () => {
    const { bot, inst } = makeMockBotInst({});
    inst._preSpawnErrDelayMs = 20;
    let reconnectCount = 0;
    inst.handleReconnect = () => { reconnectCount++; };
    inst.cleanup = () => {
        if (inst._preSpawnErrTimer) {
            clearTimeout(inst._preSpawnErrTimer);
            inst._preSpawnErrTimer = null;
        }
        if (inst._detachCoreEvents) {
            inst._detachCoreEvents();
            inst._detachCoreEvents = null;
        }
        inst.bot = null;
    };

    inst.setupEvents();
    bot.emit('error', new Error('ms auth refresh transient error'));
    assert.equal(reconnectCount, 0);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(reconnectCount, 1);
});

test('events：群组服非死亡二次 spawn 自动执行 rejoinCommand；死亡复活不误触发', async () => {
    const { bot, inst } = makeMockBotInst({ rejoinCommand: '/server survival' });
    const chats = [];
    bot.chat = (msg) => chats.push(msg);
    inst._lastAlivePos = { x: 1, y: 64, z: 1 };

    // 缩小 pushOneShot 延迟加速单测
    const origPushOneShot = inst.pushOneShot.bind(inst);
    inst.pushOneShot = (fn, ms) => origPushOneShot(fn, Math.min(ms, 20));

    inst.setupEvents();
    // 1. 首次进服（不触发切服指令）
    bot.emit('spawn');
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(chats, []);

    // 2. 死亡后 8s 内复活（不触发切服指令）
    bot.emit('death');
    bot.emit('spawn');
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(chats, []);

    // 3. 模拟超过死亡保护窗后的子服重启送回大厅 spawn
    inst._recentDeathAt = Date.now() - 20_000;
    bot.emit('spawn');
    assert.equal(inst._lastAlivePos, null, '切服后应清空旧存活坐标');
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(chats, ['/server survival']);

    inst.cleanup();
});

test('BotInstance.onNetworkChanged：退避等待中立即缩短延迟并重置退避倍率；致命断开不强行重连', () => {
    const { inst } = makeMockBotInst({});
    let initCalled = false;
    inst.init = () => { initCalled = true; };
    inst.reconnectTimer = setTimeout(() => {}, 60_000);

    const nudged = inst.onNetworkChanged(10);
    assert.equal(nudged, true);
    assert.equal(inst.reconnectBackoff, 1);
    if (inst.reconnectTimer) clearTimeout(inst.reconnectTimer);
    assert.equal(initCalled, false);

    // 致命断开或关闭自动重连时应忽略
    inst._fatalReason = 'banned';
    assert.equal(inst.onNetworkChanged(10), false);
});

test('logger：超过单日文件大小上限时自动轮转为 .1 备份', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stevedeck-logcap-'));
    const origDir = logger.logDir;
    const origMax = logger.maxFileBytes;
    const targetFile = path.join(tmpDir, 'test-cap.log');
    try {
        logger.logDir = tmpDir;
        logger.maxFileBytes = 200;
        logger._bytesSinceSizeCheck.delete(targetFile);
        for (let i = 0; i < 12; i++) {
            logger._enqueueFile(targetFile, `line-${i}-xxxxxxxxxxxxxxxxxxxxxxxxxxxx`);
            logger.flush(true);
        }
        assert.ok(fs.existsSync(`${targetFile}.1`), '超限后应生成 .1 轮转备份');
        assert.ok(fs.statSync(targetFile).size <= 260, '当前主日志文件应从头轮转保持紧凑');
    } finally {
        logger.logDir = origDir;
        logger.maxFileBytes = origMax;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
