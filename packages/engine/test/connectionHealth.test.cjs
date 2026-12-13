const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const path = require('node:path');
const mineflayer = require('mineflayer');
const protocol = createRequire(require.resolve('mineflayer')).resolve('minecraft-protocol');
const installKeepAlive = require(path.join(path.dirname(protocol), 'client/keepalive.js'));
require('tsx/cjs');
const BotInstance = require('../src/BotInstance');
const proxy = require('../src/utils/botProxy');
const logger = require('../src/utils/logger');
const {
    attachPacketClock, describeTimeout, keepAliveTimeoutMs, retryDelaySeconds,
} = require('../src/instance/connectionHealth');

function setup(context, profile) {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1700000000000 });
    const warnings = [];
    context.mock.method(logger, 'warn', message => { warnings.push(message); });
    context.mock.method(logger, 'info', () => {});
    const client = new EventEmitter();
    client.write = context.mock.fn();
    client.end = context.mock.fn();
    const bot = Object.assign(new EventEmitter(), { _client: client, player: { ping: 480 }, quit() {} });
    const instance = Object.assign(Object.create(BotInstance.prototype), {
        config: { id: 'one', username: 'example', settings: { reconnectDelay: 18 } },
        _epoch: 1, _hasSpawned: true, spawnedAt: Date.now(), timers: [], cleanupHooks: [],
        bot, _connectionProxy: profile, _proxyStatus: { handshakeMs: 135 },
        uiLog: context.mock.fn(), handleReconnect: context.mock.fn(),
        io: { to() { return this; }, emit() {} },
        onSessionEvent: context.mock.fn(),
    });
    attachPacketClock(instance, client);
    instance.setupEvents();
    client.on('error', error => bot.emit('error', error));
    installKeepAlive(client, { checkTimeoutInterval: keepAliveTimeoutMs(profile) });
    const receive = name => {
        client.emit('packet', {}, { name });
        client.emit(name, { keepAliveId: 42 });
    };
    context.after(() => instance.cleanup());
    return { client, instance, bot, receive, warnings };
}

test('只有指定代理使用 60 秒心跳窗口，缺省、越界、非数值保留原值', () => {
    assert.equal(keepAliveTimeoutMs(null), 30000);
    for (const value of [undefined, -1, 0, 29, '60', 60.5, 61, Infinity]) {
        assert.equal(keepAliveTimeoutMs({ keepAliveTimeoutSec: value }), 30000);
    }
    assert.equal(keepAliveTimeoutMs({ keepAliveTimeoutSec: 60 }), 60000);
    assert.equal(retryDelaySeconds(60, 1, null, 0), 48);
    assert.ok(Math.abs(retryDelaySeconds(60, 1, {}, 1) - 72) < 1e-9);
    const profile = { keepAliveTimeoutSec: 60 };
    assert.ok(retryDelaySeconds(18, 1, profile, 0) >= 15);
    assert.ok(retryDelaySeconds(18, 1, profile, 1) <= 20);
    assert.equal(retryDelaySeconds(18, 1.5, profile, 0.5), 27);
});

test('实际协议库遇到 45 秒心跳间隔会恢复并响应，延迟提示限频', context => {
    const { client, instance, receive, warnings } = setup(context, { keepAliveTimeoutSec: 60 });
    receive('keep_alive');
    for (let round = 0; round < 2; round++) {
        context.mock.timers.tick(44000);
        receive('chat');
        context.mock.timers.tick(1000);
        receive('keep_alive');
    }
    assert.equal(client.end.mock.callCount(), 0);
    assert.equal(client.write.mock.callCount(), 3);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /45000ms.*普通包 1000ms 前/);
    assert.equal(instance._lastDisconnectReason, undefined);
});

test('持续收到普通包也不会无限推迟心跳超时，断线记录仅一次且不泄露代理信息', context => {
    const { client, instance, bot, receive } = setup(context, {
        keepAliveTimeoutSec: 60, host: 'secret.invalid', username: 'hidden', password: 'private',
    });
    receive('keep_alive');
    context.mock.timers.tick(59900);
    receive('chat');
    assert.equal(client.end.mock.callCount(), 0);
    context.mock.timers.tick(100);
    assert.equal(client.end.mock.callCount(), 1);
    bot.emit('error', new Error('client timed out after 60000 milliseconds'));
    assert.equal(instance._timeoutHistory.length, 1);
    bot.emit('end');
    const event = instance.onSessionEvent.mock.calls[0].arguments[0];
    assert.equal(event.reason, 'timeout');
    assert.match(event.detail, /心跳超时（60s）.*60000ms 前.*普通包 100ms 前.*480ms.*135ms.*1 次/);
    assert.doesNotMatch(event.detail, /secret|hidden|private/);
    assert.equal(instance.handleReconnect.mock.callCount(), 1);
    assert.equal(client.listenerCount('packet'), 0);
});

test('直连仍在 30 秒超时，旧连接回调不会污染替代连接', context => {
    const { client, instance, bot, receive } = setup(context, null);
    const stalePacket = client.listeners('packet')[0];
    const staleError = bot.listeners('error')[0];
    receive('keep_alive');
    context.mock.timers.tick(30000);
    assert.equal(client.end.mock.callCount(), 1);
    assert.match(instance._lastDisconnectReason.detail, /心跳超时（30s）.*普通包 未收到.*直连/);
    bot.emit('end');
    stalePacket({}, { name: 'keep_alive' });
    staleError(new Error('client timed out after 30000 milliseconds'));
    assert.equal(instance._lastServerPacketAt, 0);
    assert.equal(instance._packetClock, null);
    assert.equal(instance._lastDisconnectReason, null);
});

test('超时计数只保留近一小时且容量有界', context => {
    const { instance } = setup(context, null);
    for (let count = 0; count < 120; count++) describeTimeout(instance, 60000, false);
    assert.equal(instance._timeoutHistory.length, 60);
    context.mock.timers.tick(3600000);
    assert.match(describeTimeout(instance, 60000, false), /收包超时.*1 次$/);
    assert.equal(instance._timeoutHistory.length, 1);
});

test('BotInstance 创建客户端时转交账号独立的心跳阈值', async context => {
    const { instance, bot, client } = setup(context, null);
    instance.cleanup();
    instance._forgeProbe = { isForge: false };
    instance.config.version = '1.12.2';
    instance.config.host = 'local.invalid';
    context.mock.method(proxy, 'loadBotProxy', () => ({ keepAliveTimeoutSec: 60 }));
    const create = context.mock.method(mineflayer, 'createBot', () => bot);
    await instance.init();
    assert.equal(create.mock.calls[0].arguments[0].checkTimeoutInterval, 60000);
    assert.equal(instance.bot, bot);
    assert.equal(client.listenerCount('packet'), 1);
});

test('代理隧道只上报当前连接的建连耗时，过期连接立即释放', async context => {
    const { SocksClient } = require('socks');
    context.mock.timers.enable({ apis: ['Date'], now: 1700000000000 });
    const socket = { setKeepAlive() {}, setNoDelay() {}, destroy: context.mock.fn() };
    context.mock.method(SocksClient, 'createConnection', async () => ({ socket }));
    const client = Object.assign(new EventEmitter(), { setSocket: context.mock.fn() });
    const connected = context.mock.fn();
    const profile = { host: 'proxy.invalid', port: 1080 };
    const opts = proxy.proxyOptions(profile, { host: 'game.invalid' }, () => true, connected);
    opts.connect(client);
    context.mock.timers.tick(135);
    await Promise.resolve();
    assert.equal(connected.mock.calls[0].arguments[0].handshakeMs, 135);
    opts.connect(client);
    client.emit('end');
    await Promise.resolve();
    assert.equal(connected.mock.callCount(), 1);
    assert.equal(client.setSocket.mock.callCount(), 1);
    assert.equal(socket.destroy.mock.callCount(), 1);
});
