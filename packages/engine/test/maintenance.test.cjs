const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { performance } = require('node:perf_hooks');
const { createMaintenanceScheduler, maintenance } = require('../src/instance/maintenance');
const { attachSessionChecks } = require('../src/instance/sessionChecks');
const { attachIdlePhysics } = require('../src/instance/idlePhysics');
const attachInventory = require('../src/modules/player_inventory');
const attachSchedules = require('../src/modules/scheduler');
const logger = require('../src/utils/logger');

function clock() {
    let time = 0;
    let pending = null;
    const errors = [];
    const now = () => time;
    function schedule(callback, delay) {
        assert.equal(pending, null, 'only one outstanding timer');
        assert.ok(delay > 0);
        pending = { callback, at: time + delay, unref() {} };
        return pending;
    }
    function cancel(handle) {
        if (handle == null) return;
        assert.equal(handle, pending);
        pending = null;
    }
    function advance(target) {
        let turns = 0;
        while (pending && pending.at <= target) {
            const { callback, at } = pending;
            pending = null;
            time = Math.max(time, at);
            callback();
            assert.ok(++turns < 10000, 'timer loop');
        }
        time = Math.max(time, target);
        return turns;
    }
    const scheduler = createMaintenanceScheduler({
        now, schedule, cancel, onError: (name, error) => errors.push([name, error.message]),
    });
    return {
        now, schedule, cancel, scheduler, advance, errors,
        jump: duration => { time += duration; },
        next: () => pending?.at,
    };
}

function session() {
    return { bot: {}, _epoch: 1 };
}

test('50 号 250 项检查共用一个计时器，分十批开始，满载时限制每轮工作量', () => {
    const timer = clock();
    const accounts = Array.from({ length: 50 }, session);
    const periods = [1000, 2000, 10000, 20000, 30000];
    const perTurn = new Map();
    const counts = new Map();
    for (const account of accounts) {
        const calls = new Map();
        counts.set(account, calls);
        for (const period of periods) {
            timer.scheduler.every(account, String(period), period, () => {
                perTurn.set(timer.now(), (perTurn.get(timer.now()) || 0) + 1);
                calls.set(period, (calls.get(period) || 0) + 1);
            });
        }
    }
    assert.equal(timer.advance(999), 0);
    assert.equal(timer.advance(1999), 10);
    assert.deepEqual([...perTurn.values()], Array(10).fill(5));
    timer.advance(60990);
    assert.equal(Math.max(...perTurn.values()), 12);
    for (const account of accounts) {
        for (const period of periods) assert.equal(counts.get(account).get(period), 60000 / period);
        timer.scheduler.stop(account);
    }
    assert.equal(timer.next(), undefined);
    assert.deepEqual(timer.errors, []);
});

test('长时间停顿只执行一次到期检查，耗时任务后让出事件循环', () => {
    const timer = clock();
    const account = session();
    const calls = [];
    timer.scheduler.every(account, 'slow', 1000, () => {
        calls.push('slow');
        timer.jump(5);
    });
    timer.scheduler.every(account, 'next', 1000, () => calls.push('next'));
    timer.jump(3600123);
    timer.advance(timer.now());
    assert.deepEqual(calls, ['slow']);
    timer.advance(timer.now() + 1);
    assert.deepEqual(calls, ['slow', 'next']);
    assert.ok(timer.next() >= timer.now() + 900);
    timer.scheduler.stop(account);
    assert.equal(timer.next(), undefined);
});

test('同名替换、旧取消函数、切连接和销毁互相隔离', () => {
    const timer = clock();
    const account = session();
    const calls = [];
    const stopOld = timer.scheduler.every(account, 'status', 1000, () => calls.push('old'));
    const stopCurrent = timer.scheduler.every(account, 'status', 1000, () => calls.push('current'));
    stopOld();
    timer.advance(1000);
    assert.deepEqual(calls, ['current']);
    account._epoch++;
    timer.scheduler.every(account, 'status', 1000, () => calls.push('new'));
    stopCurrent();
    timer.advance(2000);
    assert.deepEqual(calls, ['current', 'new']);
    account.bot = {};
    timer.advance(3000);
    assert.equal(timer.next(), undefined);
    timer.scheduler.every(account, 'status', 1000, () => calls.push('destroyed'));
    account.destroyed = true;
    timer.advance(4000);
    assert.equal(timer.next(), undefined);
    assert.deepEqual(calls, ['current', 'new']);
});

test('同批回调内退出会移除本账号其余检查，不影响其他账号', () => {
    const timer = clock();
    const first = session();
    const second = session();
    const calls = [];
    timer.scheduler.every(first, 'exit', 1000, () => timer.scheduler.stop(first));
    timer.scheduler.every(first, 'old', 1000, () => calls.push('old'));
    timer.scheduler.every(second, 'active', 1000, () => calls.push('active'));
    timer.advance(2600);
    assert.deepEqual(calls, ['active', 'active']);
    timer.scheduler.stop(second);
    assert.equal(timer.next(), undefined);
});

test('异常和慢 Promise 不阻塞其他号，同一异步检查不会重入', async () => {
    const timer = clock();
    const first = session();
    const second = session();
    let reject;
    let pendingCalls = 0;
    let otherCalls = 0;
    timer.scheduler.every(first, 'broken', 1000, () => { throw Error('sync'); });
    timer.scheduler.every(first, 'busy', 1000, () => {
        pendingCalls++;
        return new Promise((_resolve, fail) => { reject = fail; });
    });
    timer.scheduler.every(second, 'healthy', 1000, () => { otherCalls++; });
    timer.advance(2400);
    assert.equal(pendingCalls, 1);
    assert.equal(otherCalls, 2);
    reject(Error('async'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(timer.errors, [['broken', 'sync'], ['broken', 'sync'], ['busy', 'async']]);
    timer.advance(3000);
    assert.equal(pendingCalls, 2);
    timer.scheduler.stop(first);
    timer.scheduler.stop(second);
    assert.equal(timer.next(), undefined);
});

function useClock(context) {
    const timer = clock();
    context.mock.method(performance, 'now', timer.now);
    context.mock.method(Date, 'now', () => 100000 + timer.now());
    context.mock.method(global, 'setTimeout', timer.schedule);
    context.mock.method(global, 'clearTimeout', timer.cancel);
    context.mock.method(logger, 'error', (...args) => timer.errors.push(args));
    context.mock.method(logger, 'warn', () => {});
    context.mock.method(logger, 'flush', () => {});
    return timer;
}

test('实际挂载休眠、背包、状态、区块和静默检查，多号停止后零残留', context => {
    const timer = useClock(context);
    const statuses = [];
    const pruned = [];
    const accounts = [];
    context.after(() => {
        for (const account of accounts) maintenance.stop(account);
    });
    for (let index = 0; index < 20; index++) {
        const bot = Object.assign(new EventEmitter(), {
            entity: { position: { x: 0, y: 64, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, onGround: true },
            inventory: Object.assign(new EventEmitter(), { slots: Array(46).fill(null) }),
            world: { async: { columns: { '88,0': {} } }, unloadColumn() { pruned.push(index); } },
            physicsEnabled: true,
        });
        const account = {
            bot, _epoch: 1, _hasSpawned: true, config: { settings: {} }, spawnedAt: Date.now(),
            hasWatchers: () => false, updateStatus() { statuses.push(index); },
        };
        accounts.push(account);
        attachIdlePhysics(account);
        attachInventory(account);
        attachSessionChecks(account);
    }
    timer.advance(5100);
    assert.ok(accounts.every(account => account._physicsSleeping));
    timer.advance(31000);
    assert.equal(statuses.length, 20 * 15);
    assert.equal(new Set(pruned).size, 20);
    assert.equal(pruned.length, 20);
    for (const account of accounts) {
        maintenance.stop(account);
        for (const hook of account.cleanupHooks) hook();
    }
    assert.equal(timer.next(), undefined);
    assert.deepEqual(timer.errors, []);
});

test('静默检查保留 60 秒阈值，关闭自动重连时跳过，恢复后仅触发一次', context => {
    const timer = useClock(context);
    const reconnect = context.mock.fn();
    const instance = {
        ...session(), _hasSpawned: true, spawnedAt: Date.now(), config: { settings: { autoReconnect: false } },
        io: { to() { return this; }, emit() {} }, updateStatus() {}, uiLog() {},
        cleanup() { maintenance.stop(this); }, handleReconnect: reconnect,
    };
    context.after(() => maintenance.stop(instance));
    attachSessionChecks(instance);
    timer.advance(61000);
    assert.equal(reconnect.mock.callCount(), 0);
    instance.config.settings.autoReconnect = true;
    instance._lastServerPacketAt = Date.now();
    timer.advance(120000);
    assert.equal(reconnect.mock.callCount(), 0);
    timer.advance(200000);
    assert.equal(reconnect.mock.callCount(), 1);
    assert.equal(instance._lastDisconnectReason.reason, 'timeout');
    assert.equal(timer.next(), undefined);
    assert.deepEqual(timer.errors, []);
});

test('多号定时指令共享检查，当分钟每号只触发一次，清空和旧刷新均不会重启', context => {
    context.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 1, 10, 0, 0).getTime() });
    const timer = useClock(context);
    const sent = [];
    const accounts = Array.from({ length: 3 }, (_, index) => ({
        bot: { entity: {}, chat(message) { sent.push([index, message]); } },
        config: { settings: { schedules: [{ time: '10:00', command: 'hello' }] } },
        io: { to() { return this; }, emit() {} },
    }));
    context.after(() => {
        for (const account of accounts) maintenance.stop(account);
    });
    for (const account of accounts) attachSchedules(account);
    accounts[2].config.settings.schedules = [];
    accounts[2].refreshScheduler();
    timer.advance(40000);
    assert.deepEqual(sent, [[0, 'hello'], [1, 'hello']]);
    for (const account of accounts) {
        const refresh = account.refreshScheduler;
        for (const hook of account.cleanupHooks) hook();
        refresh();
    }
    assert.equal(timer.next(), undefined);
    assert.deepEqual(timer.errors, []);
});
