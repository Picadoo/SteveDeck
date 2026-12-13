const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { measure, traceIntervals } = require('./loopbackMetrics.cjs');

test('统一调度的回调保留返回值、取消函数和原始周期，结束追踪后恢复注册入口', () => {
    const account = {};
    const stop = () => {};
    let run;
    function every(instance, name, period, callback) {
        assert.equal(instance, account);
        assert.equal(name, 'inventory');
        assert.equal(period, 10000);
        run = callback;
        return stop;
    }
    const scheduler = { every };
    const restore = traceIntervals(scheduler);
    try {
        assert.equal(scheduler.every(account, 'inventory', 10000, () => 42), stop);
        assert.equal(run(), 42);
    } finally {
        restore();
    }
    assert.equal(scheduler.every, every);
});

test('回环追踪关联一次慢定时器的收包，并恢复原始计时器与已有监听', async () => {
    const client = new EventEmitter();
    const bots = [{ bot: { _client: client }, _physicsSleeping: true }];
    const observer = () => {};
    client.on('packet', observer);
    const original = global.setInterval;
    const restore = traceIntervals();
    const lock = new Int32Array(new SharedArrayBuffer(4));
    const timer = setInterval(function (count) {
        if (client.listenerCount('packet') < 2) return;
        clearInterval(this);
        for (let index = 0; index < count; index++) client.emit('packet');
        Atomics.wait(lock, 0, 0, 55);
    }, 5, 7);
    try {
        const sample = await measure(bots, 125, true, () => {});
        assert.equal(sample.sleeping, 1);
        assert.ok(sample.stalls >= 1);
        assert.ok(sample.longest.length <= 5);
        const slow = sample.longest.find(gap => gap.packets === 7);
        assert.equal(slow.period, 5);
        assert.ok(slow.maxTimerMs >= 40);
        assert.ok(slow.timerMs >= slow.maxTimerMs);
        assert.ok(slow.gcMs >= 0);
        assert.deepEqual(client.listeners('packet'), [observer]);
        const plain = await measure(bots, 15, false);
        assert.equal('longest' in plain, false);
        assert.deepEqual(client.listeners('packet'), [observer]);
    } finally {
        clearInterval(timer);
        restore();
    }
    assert.equal(global.setInterval, original);
});
