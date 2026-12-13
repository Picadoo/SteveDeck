const { monitorEventLoopDelay, PerformanceObserver, performance } = require('node:perf_hooks');
const { setImmediate: nextTurn, setTimeout: wait } = require('node:timers/promises');

const round = number => +number.toFixed(2);
const interval = global.setInterval;
let active;

function timedCallback(callback, period) {
    return function timed(...values) {
        const window = active;
        if (!window) return callback.apply(this, values);
        const start = performance.now();
        try {
            return callback.apply(this, values);
        } finally {
            const elapsed = performance.now() - start;
            window.timerMs += elapsed;
            if (elapsed > window.maxTimerMs) {
                window.maxTimerMs = elapsed;
                window.period = period;
            }
        }
    };
}

function traceIntervals(maintenance) {
    const every = maintenance?.every;
    if (maintenance) {
        maintenance.every = (instance, name, period, callback) =>
            every(instance, name, period, timedCallback(callback, period));
    }
    global.setInterval = function traced(callback, period, ...args) {
        return interval(timedCallback(callback, period), period, ...args);
    };
    return () => {
        global.setInterval = interval;
        if (maintenance) maintenance.every = every;
    };
}

function memory() {
    const { rss, heapUsed, arrayBuffers } = process.memoryUsage();
    return { rssMiB: round(rss / 1048576), heapMiB: round(heapUsed / 1048576), arraysMiB: round(arrayBuffers / 1048576) };
}

async function afterCollection(bots, previous = []) {
    await nextTurn();
    global.gc();
    await nextTurn();
    global.gc();
    return {
        ...memory(), previous: previous.length, retained: previous.filter(item => item.deref()).length,
        hooks: bots.reduce((sum, instance) => sum + instance.cleanupHooks.length, 0),
        timers: bots.reduce((sum, instance) => sum + instance.timers.length, 0),
        listeners: bots.reduce((sum, instance) => sum + [instance.bot, instance.bot?._client].reduce((total, emitter) =>
            total + (emitter?.eventNames().reduce((size, event) => size + emitter.listenerCount(event), 0) ?? 0), 0), 0),
        liveTimeouts: process.getActiveResourcesInfo().filter(name => name === 'Timeout').length,
    };
}

function sample(start) {
    return { start, packets: 0, timerMs: 0, maxTimerMs: 0, period: null, gcMs: 0 };
}

function traceWindows(bots, start, snapshot) {
    const clients = bots.map(instance => instance.bot._client);
    const countPacket = () => { if (active) active.packets++; };
    for (const client of clients) client.on('packet', countPacket);
    active = sample(start);
    let busy = performance.eventLoopUtilization();
    let lastReport = start;
    let stalls = 0;
    const longest = [];
    const record = () => {
        const now = performance.now();
        const gap = now - active.start;
        const current = performance.eventLoopUtilization();
        if (gap >= 40) {
            stalls++;
            const used = performance.eventLoopUtilization(current, busy);
            longest.push({
                start: active.start, end: now, gapMs: round(gap), busyMs: round(used.active), gcMs: active.gcMs,
                packets: active.packets, timerMs: round(active.timerMs),
                maxTimerMs: round(active.maxTimerMs), period: active.period,
            });
            longest.sort((left, right) => right.gapMs - left.gapMs);
            if (longest.length > 5) longest.pop();
        }
        if (now - lastReport >= 30000) {
            snapshot({ seconds: round((now - start) / 1000), ...memory(), stalls });
            lastReport = now;
        }
        busy = current;
        active = sample(now);
    };
    const probe = interval(record, 10);
    return {
        collect(entry) {
            const end = entry.startTime + entry.duration;
            active.gcMs += Math.max(0, end - Math.max(active.start, entry.startTime));
            if (entry.startTime >= active.start) return;
            for (const gap of longest) {
                gap.gcMs += Math.max(0, Math.min(gap.end, end) - Math.max(gap.start, entry.startTime));
            }
        },
        finish() {
            clearInterval(probe);
            for (const client of clients) client.removeListener('packet', countPacket);
            record();
            active = undefined;
            return {
                stalls, longest: longest.map(({ start: from, end, gcMs, ...data }) => ({
                    atMs: round(from - start), ...data, gcMs: round(gcMs),
                })),
            };
        },
    };
}

async function measure(bots, duration, trace, snapshot) {
    global.gc?.();
    await wait(30);
    let collections = 0;
    let gcMs = 0;
    let windows;
    const capture = entries => {
        for (const event of entries) {
            collections++;
            gcMs += event.duration;
            windows?.collect(event);
        }
    };
    const observer = new PerformanceObserver(list => capture(list.getEntries()));
    observer.observe({ entryTypes: ['gc'] });
    const delay = monitorEventLoopDelay({ resolution: 5 });
    const start = performance.now();
    if (trace) windows = traceWindows(bots, start, snapshot);
    delay.enable();
    const cpu = process.cpuUsage();
    const loop = performance.eventLoopUtilization();
    await wait(duration);
    const elapsed = performance.now() - start;
    const usage = process.cpuUsage(cpu);
    const { utilization } = performance.eventLoopUtilization(loop);
    delay.disable();
    capture(observer.takeRecords());
    observer.disconnect();
    return {
        elapsedMs: Math.round(elapsed), sleeping: bots.filter(bot => bot._physicsSleeping).length,
        cpuCorePct: round((usage.user + usage.system) / (elapsed * 10)), loopPct: round(utilization * 100),
        ...memory(), p99Ms: round(delay.percentile(99) / 1e6), maxMs: round(delay.max / 1e6),
        collections, gcMs: round(gcMs), ...windows?.finish(),
    };
}

module.exports = { afterCollection, measure, traceIntervals };
