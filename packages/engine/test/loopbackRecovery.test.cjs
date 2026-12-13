const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
require('tsx/cjs');
const BotInstance = require('../src/BotInstance');
const { botManager } = require('../src/botManager');
const logger = require('../src/utils/logger');
const { scheduleReconnect, cancelReconnect, noteThrottle } = require('../src/instance/reconnectQueue');
const { watchWorldEntities } = require('../src/instance/worldEntities');
const protocol = createRequire(createRequire(require.resolve('mineflayer')).resolve('minecraft-protocol'));
const keepalive = protocol('./client/keepalive');

test.beforeEach(context => {
    context.mock.method(logger, 'info', () => {});
    context.mock.method(logger, 'warn', () => {});
    context.mock.method(logger, 'error', () => {});
    context.mock.method(logger, 'flush', () => {});
});

test('网络抖动不能跳过维护等待，手动重连仍可立即替代自动等待', context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const instance = fixture(context, 'maintenance.invalid');
    const manager = new botManager.constructor();
    manager.bots.set('fixture', instance);
    manager.configs = [{ id: 'fixture' }];
    instance.bot = null;
    instance._maintenanceKick = true;
    instance.handleReconnect();
    assert.equal(manager.healthCounts().reconnecting, 1);
    assert.equal(instance.reconnectAttempts, 0);
    clock.tick(20000);
    assert.equal(instance.onNetworkChanged(0), false);
    clock.tick(579999);
    assert.equal(instance.init.mock.callCount(), 0);
    clock.tick(1);
    assert.equal(instance.init.mock.callCount(), 1);
    instance._maintenanceKick = true;
    instance.handleReconnect();
    instance.reconnect();
    clock.tick(1000);
    assert.equal(instance.init.mock.callCount(), 2);
    clock.tick(600000);
    assert.equal(instance.init.mock.callCount(), 2);
});

test('最后一次重试仍可加速，次数耗尽后网络事件不复活，放宽上限后允许恢复', context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const instance = fixture(context, 'exhausted.invalid');
    const manager = new botManager.constructor();
    manager.bots.set('fixture', instance);
    manager.configs = [{ id: 'fixture' }];
    instance.bot = null;
    instance.notifyEvent = context.mock.fn();
    instance.maxReconnectAttempts = 1;
    instance.handleReconnect();
    assert.equal(manager.healthCounts().reconnecting, 1);
    assert.equal(instance.onNetworkChanged(), true);
    clock.tick(300);
    assert.equal(instance.init.mock.callCount(), 1);
    instance.handleReconnect();
    assert.equal(instance.notifyEvent.mock.callCount(), 1);
    assert.equal(manager.healthCounts().reconnecting, 0);
    assert.equal(instance.onNetworkChanged(), false);
    clock.tick(60000);
    assert.equal(instance.init.mock.callCount(), 1);
    instance.maxReconnectAttempts = 2;
    assert.equal(instance.onNetworkChanged(), true);
    clock.tick(300);
    assert.equal(instance.init.mock.callCount(), 2);
    clock.tick(1500);
});

test('等待时关闭自动重连会取消计时并清除重连状态，保留手动请求', context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const instance = fixture(context, 'disabled.invalid');
    const manager = new botManager.constructor();
    const config = { ...instance.config, id: 'fixture', ownerId: 'owner', settings: { autoReconnect: true } };
    instance.config = config;
    manager.bots.set(config.id, instance);
    manager.configs = [config];
    manager.configById.set(config.id, config);
    instance.bot = null;
    instance.handleReconnect();
    assert.equal(manager.healthCounts().reconnecting, 1);
    const toggle = autoReconnect => assert.equal(manager.updateBot(config.id, { settings: { autoReconnect } }), true);
    toggle(false);
    assert.equal(instance.reconnectTimer, null);
    assert.equal(manager.healthCounts().reconnecting, 0);
    toggle(true);
    clock.tick(60000);
    assert.equal(manager.healthCounts().reconnecting, 0);
    assert.equal(instance.init.mock.callCount(), 0);
    instance.reconnect();
    toggle(false);
    clock.tick(1000);
    assert.equal(instance.init.mock.callCount(), 1);
});

test('连接过程中关闭自动重连，失败后重新开启不会保留旧重试和维护状态', context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const instance = fixture(context, 'inflight.invalid');
    instance.bot = null;
    instance.handleReconnect();
    clock.tick(10000);
    assert.equal(instance.init.mock.callCount(), 1);
    instance.config.settings.autoReconnect = false;
    instance._maintenanceKick = true;
    instance.handleReconnect();
    instance.config.settings.autoReconnect = true;
    assert.equal(instance.reconnectAttempts, 0);
    assert.equal(instance.reconnectBackoff, 1);
    assert.equal(instance.reconnectTimer, null);
    instance.handleReconnect();
    assert.equal(instance.reconnectAttempts, 1);
    clock.tick(10000);
    assert.equal(instance.init.mock.callCount(), 2);
    clock.tick(1500);
});

function fixture(context, host, port = 25565) {
    const bot = Object.assign(new EventEmitter(), { _client: new EventEmitter(), quit: context.mock.fn() });
    const instance = Object.assign(Object.create(BotInstance.prototype), {
        config: { username: 'fixture', host, port, settings: {} },
        bot, _epoch: 1, cleanupHooks: [], timers: [], init: context.mock.fn(),
        io: { to() { return this; }, emit() {} }, uiLog() {},
        reconnectAttempts: 0, reconnectBackoff: 1, maxReconnectAttempts: 3,
    });
    context.after(() => instance.cleanup());
    return instance;
}

test('同服按到期顺序错峰，换地址、端口和代理不互相阻塞', context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const first = fixture(context, 'Local.invalid');
    const second = fixture(context, 'local.invalid');
    const other = fixture(context, 'different.invalid');
    const port = fixture(context, 'local.invalid', 25566);
    const proxy = fixture(context, 'local.invalid');
    proxy._connectionProxy = { host: 'route.invalid', port: 1080 };
    const sameProxy = fixture(context, 'local.invalid');
    sameProxy._connectionProxy = { host: 'ROUTE.INVALID', port: 1080 };
    for (const instance of [first, second, other, port, proxy, sameProxy]) scheduleReconnect(instance, 100);
    clock.tick(100);
    for (const instance of [first, other, port, proxy]) assert.equal(instance.init.mock.callCount(), 1);
    clock.tick(1499);
    for (const instance of [second, sameProxy]) assert.equal(instance.init.mock.callCount(), 0);
    clock.tick(1);
    for (const instance of [second, sameProxy]) {
        assert.equal(instance.init.mock.callCount(), 1);
        assert.equal(instance.reconnectTimer, null);
    }
    clock.tick(1500);
});

test('排队期间停止、取消、关闭自动重连和网络变化都不会产生重复会话', context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const instances = Array.from({ length: 6 }, () => fixture(context, 'cancel.invalid'));
    const [first, stopped, cancelled, disabled, changed, last] = instances;
    for (const instance of instances) scheduleReconnect(instance, 10);
    clock.tick(10);
    stopped.stop();
    cancelReconnect(cancelled);
    disabled.config.settings.autoReconnect = false;
    assert.equal(changed.onNetworkChanged(0), true);
    assert.equal(changed.onNetworkChanged(0), true);
    clock.tick(300);
    clock.tick(1200);
    assert.equal(last.init.mock.callCount(), 1);
    assert.equal(changed.init.mock.callCount(), 0);
    clock.tick(1500);
    clock.tick(1500);
    for (const instance of [stopped, cancelled, disabled]) assert.equal(instance.init.mock.callCount(), 0);
    for (const instance of [first, changed, last]) assert.equal(instance.init.mock.callCount(), 1);
    assert.ok(instances.every(instance => instance.reconnectTimer === null));
});

test('首号确认登录后才重新计时，慢登录不会压缩后续账号间距', context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const first = fixture(context, 'slow.invalid');
    const second = fixture(context, 'slow.invalid');
    first.init = () => { first.bot = new EventEmitter(); };
    for (const instance of [first, second]) scheduleReconnect(instance, 10);
    clock.tick(10);
    clock.tick(2000);
    assert.equal(second.init.mock.callCount(), 0);
    first.bot.emit('login');
    assert.equal(first.bot.listenerCount('end'), 0);
    assert.equal(first.bot.listenerCount('login'), 0);
    clock.tick(1499);
    assert.equal(second.init.mock.callCount(), 0);
    clock.tick(1);
    assert.equal(second.init.mock.callCount(), 1);
    clock.tick(1500);
});

test('未确认登录最多占用五秒，迟到的确认与断开不阻塞下一号', context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const first = fixture(context, 'lag.invalid');
    const second = fixture(context, 'lag.invalid');
    const third = fixture(context, 'lag.invalid');
    first.init = () => { first.bot = new EventEmitter(); };
    for (const instance of [first, second, third]) scheduleReconnect(instance, 10);
    clock.tick(10);
    clock.tick(4999);
    assert.equal(second.init.mock.callCount(), 0);
    clock.tick(1);
    assert.equal(second.init.mock.callCount(), 1);
    clock.tick(800);
    first.bot.emit('login');
    first.bot.emit('end');
    clock.tick(700);
    assert.equal(third.init.mock.callCount(), 1);
    clock.tick(1500);
});

test('异步探测后登录失败能释放队列，明确限流的冷却优先', async context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const first = fixture(context, 'deferred.invalid');
    const second = fixture(context, 'deferred.invalid');
    first.init = async () => {
        await Promise.resolve();
        first.bot = new EventEmitter();
    };
    for (const instance of [first, second]) scheduleReconnect(instance, 10);
    clock.tick(10);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(first.bot.listenerCount('login'), 1);
    noteThrottle(first, 'Connection throttled');
    clock.tick(200);
    first.bot.emit('end');
    assert.equal(first.bot.listenerCount('login'), 0);
    clock.tick(4799);
    assert.equal(second.init.mock.callCount(), 0);
    clock.tick(1);
    assert.equal(second.init.mock.callCount(), 1);
    clock.tick(5000);
});

test('明确的 Connection throttled 通知让同出口队列延后，普通提示不会扩大退避', context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const first = fixture(context, 'delay.invalid');
    const second = fixture(context, 'delay.invalid');
    const third = fixture(context, 'delay.invalid');
    first.setupEvents();
    for (const instance of [first, second, third]) scheduleReconnect(instance, 100);
    clock.tick(100);
    clock.tick(1000);
    first.bot.emit('kicked', { text: '§cConnection throttled! Please wait.' });
    clock.tick(4999);
    assert.equal(second.init.mock.callCount(), 0);
    clock.tick(1);
    assert.equal(second.init.mock.callCount(), 1);
    clock.tick(4999);
    assert.equal(third.init.mock.callCount(), 0);
    clock.tick(1);
    assert.equal(third.init.mock.callCount(), 1);
    clock.tick(5000);
    noteThrottle(first, 'Connection reset');
    scheduleReconnect(first, 10);
    clock.tick(10);
    assert.equal(first.init.mock.callCount(), 2);
    clock.tick(1500);
});

test('跨维度只移除旧实体和载具引用，保留自身与 TAB，不触发击杀结算', () => {
    for (const [source, destination] of [
        [{ dimension: 0 }, { dimension: -1 }],
        [{ worldName: 'first', dimension: {} }, { worldName: 'second', dimension: {} }],
        [{ worldState: { name: 'first', dimension: 0 } }, { worldState: { name: 'second', dimension: 0 } }],
        [{ worldState: { name: 'same', dimension: 0 } }, { worldState: { name: 'same', dimension: 1 } }],
        [{ worldName: 'same', dimension: 'overworld' }, { worldName: 'same', dimension: 'nether' }],
    ]) {
        const bot = new EventEmitter();
        const client = bot._client = new EventEmitter();
        const player = { id: 2, username: 'Visitor' };
        const mob = { id: 3 };
        const self = bot.entity = { id: 1, passengers: [player], vehicle: mob };
        bot.vehicle = mob;
        bot.entities = { 1: self, 2: player, 3: mob };
        bot.players = { Visitor: { entity: player, ping: 12 }, Local: { entity: self } };
        const detach = watchWorldEntities(bot);
        let gone = 0;
        bot.on('entityGone', () => gone++);
        client.emit('login', source);
        client.emit('respawn', source);
        client.emit('respawn', {});
        assert.equal(bot.entities[3], mob);
        client.emit('respawn', destination);
        assert.deepEqual(Object.values(bot.entities), [self]);
        assert.equal(mob.isValid, false);
        assert.equal(player.isValid, false);
        assert.equal(bot.players.Visitor.entity, null);
        assert.equal(bot.players.Visitor.ping, 12);
        assert.equal(bot.players.Local.entity, self);
        assert.equal(self.vehicle, null);
        assert.equal(bot.vehicle, null);
        assert.deepEqual(self.passengers, []);
        assert.equal(gone, 0);
        const fresh = bot.entities[3] = { id: 3 };
        client.emit('respawn', destination);
        assert.equal(bot.entities[3], fresh);
        detach();
        assert.equal(client.listenerCount('login'), 0);
        assert.equal(client.listenerCount('respawn'), 0);
    }
});

test('手动停机保留协议层异步 end 清理，已关闭的连接不重复启动 30 秒关闭计时', context => {
    const clock = context.mock.timers;
    clock.enable({ apis: ['setTimeout'] });
    const instance = fixture(context, 'end.invalid');
    const client = Object.assign(instance.bot._client, {
        socket: {}, ended: false, end: context.mock.fn(), write() {},
    });
    keepalive(client, { checkTimeoutInterval: 30000 });
    client.emit('keep_alive', { keepAliveId: 42 });
    instance.stop();
    client.emit('end');
    clock.tick(31000);
    assert.equal(client.end.mock.callCount(), 0);
    assert.equal(client.listenerCount('end'), 0);
    const closed = fixture(context, 'closed.invalid');
    const bot = closed.bot;
    Object.assign(bot._client, { socket: {}, ended: true });
    closed.cleanup();
    assert.equal(bot.quit.mock.callCount(), 0);
});

test('协议断线、同步 quit 和异步 quit 都只执行一次扩展结束回调', context => {
    for (const mode of ['remote', 'sync', 'async']) {
        const instance = fixture(context, `${mode}.invalid`);
        const bot = instance.bot;
        const before = context.mock.fn();
        const after = context.mock.fn();
        instance.handleReconnect = context.mock.fn();
        bot.on('end', before);
        instance.setupEvents();
        bot.on('end', after);
        if (mode === 'sync') bot.quit = () => bot.emit('end', 'sync');
        if (mode === 'remote') bot.emit('end', 'remote');
        else instance.stop();
        bot.emit('end', 'late');
        assert.equal(before.mock.callCount(), 1, mode);
        assert.equal(after.mock.callCount(), 1, mode);
        assert.equal(instance.handleReconnect.mock.callCount(), Number(mode === 'remote'));
    }
});
