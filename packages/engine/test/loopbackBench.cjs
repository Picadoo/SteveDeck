require('./isolateData.cjs');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { constants, setPriority } = require('node:os');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { afterCollection, measure, traceIntervals } = require('./loopbackMetrics.cjs');

const { values } = parseArgs({ options: {
    accounts: { type: 'string', default: '2' },
    seconds: { type: 'string', default: '3' },
    recovery: { type: 'boolean' },
    terrain: { type: 'boolean' },
    rounds: { type: 'string', default: '1' },
    trace: { type: 'boolean' },
    'no-drop': { type: 'boolean' },
    'login-lag': { type: 'string', default: '0' },
} });
const count = Number(values.accounts);
const seconds = Number(values.seconds);
const rounds = Number(values.rounds);
const loginLag = Number(values['login-lag']);
assert.ok(Number.isInteger(count) && count > 0 && count <= 50, '账号数须为 1～50');
assert.ok(Number.isInteger(seconds) && seconds > 0 && seconds <= 3600, '采样秒数须为 1～3600');
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 60, '轮数须为 1～60');
assert.ok(!values['no-drop'] || (rounds === 1 && !values.recovery), '--no-drop 适用于单轮性能采样');
assert.ok(Number.isInteger(loginLag) && loginLag >= 0 && loginLag <= 4000, '首号重连延迟须为 0～4000 毫秒');
assert.ok(global.gc, '请使用 node --expose-gc');
process.env.LOG_LEVEL = 'ERROR';
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
const stopTrace = values.trace ? traceIntervals(require('../dist/instance/maintenance').maintenance) : null;
const BotInstance = require('../dist/BotInstance');
const bots = [];
const events = [];
let droppedAt;
const broadcaster = {
    to() { return this; },
    emit(event, payload) {
        if (!droppedAt || event !== 'log' || events.length >= 400 || !/^LocalBench\d+$/.test(payload?.user)) return;
        const kind = payload.kind || (payload.msg?.includes('正在连接') ? 'init' : payload.level);
        if (!kind) return;
        events.push({ at: Math.round(performance.now() - droppedAt), account: Number(payload.user.slice(10)), kind });
    },
    hasClients: () => false,
};
let cycle = 1;
const report = (phase, data) => console.log(JSON.stringify({
    phase, cycle, accounts: count, wallMs: values.trace ? Date.now() : undefined, ...data,
}));
const online = () => bots.filter(instance => instance._hasSpawned && instance.bot?.entity).length;

function loaded(nether = false) {
    const top = (nether ? 87 : 1) << 4;
    for (const instance of bots) {
        const world = instance.bot?.world;
        for (let index = 0; index < 25; index++) {
            const column = world?.getColumn(index % 5 - 2, Math.floor(index / 5) - 2);
            if (column?.getBlockStateId({ x: 8, y: 63, z: 8 }) !== top) return false;
            if (values.terrain && column.getBlockStateId({ x: 8, y: 0, z: 8 }) !== 112) return false;
        }
    }
    return true;
}

async function until(condition, label, timeout = 12000) {
    const start = performance.now();
    while (!condition()) {
        if (performance.now() - start > timeout) throw Error(`${label}超时，在线 ${online()}/${count}`);
        await wait(40);
    }
}

async function sample(phase, duration) {
    const metrics = await measure(bots, duration, values.trace, data => report('sample', { mode: phase, online: online(), ...data }));
    report(phase, { online: online(), ...metrics });
    assert.equal(online(), count);
}

async function exercise(command) {
    await wait(5200);
    await sample('idle', seconds * 1000);
    const idle = await command('stats');
    assert.equal(idle.responding, count);
    for (const instance of bots) instance.bot.setControlState('forward', true);
    await until(() => bots.every(instance => Math.abs(instance.bot.entity.position.z - 8) > 0.3), '移动');
    for (const instance of bots) instance.bot.clearControlStates();
    await wait(300);
    const movement = await command('stats');
    assert.equal(movement.movers, count);
    await command('crowd');
    await until(() => bots.every(instance => instance.bot.entities[10063]), '实体同步');
    for (const instance of bots) instance.combatConfig.enabled = true;
    await sample('combat', Math.max(2000, seconds * 1000));
    await command('stall');
    await wait(900);
    const silence = Math.min(...bots.map(instance => Date.now() - instance._lastServerPacketAt));
    assert.ok(silence > 500, `模拟延迟未生效 ${silence} ms`);
    const resume = Date.now();
    await until(() => bots.every(instance => instance._lastServerPacketAt > resume), '延迟结束后收包');
    assert.equal(online(), count);
    report('stall', { silenceMs: silence, online: online() });
    for (const instance of bots) instance.combatConfig.enabled = false;
    const crowd = await command('nether');
    assert.equal(crowd.attackers, count);
    await until(() => bots.every(instance => instance.bot.game.dimension === 'the_nether') && loaded(true), '切入下界');
    await command('overworld');
    await until(() => bots.every(instance => instance.bot.game.dimension === 'overworld') && loaded(), '返回主世界');
    assert.ok(bots.every(instance => Object.keys(instance.bot.entities).length === 1));
    report('world', { ...crowd, switches: 2, columnsPerWorld: 25 });
}

function connections() {
    return bots.flatMap(instance => [instance.bot, instance.bot._client, instance.bot.world].map(value => new WeakRef(value)));
}

async function recover(command) {
    if (cycle > 1) await until(() => bots.every(instance => !instance.reconnectAttempts), '上一轮重连计数归零', 35000);
    const previous = connections();
    const dropped = performance.now();
    events.length = 0;
    droppedAt = dropped;
    await command('drop');
    try {
        await until(() => bots.every(instance => instance._connEpoch > cycle ||
            (instance.reconnectAttempts >= 3 && !instance.bot && !instance.reconnectTimer)), '重连', 20000 + count * 2500);
        const result = await command('stats');
        report('recovery', { ...result, loginLag, elapsedMs: Math.round(performance.now() - dropped) });
        assert.equal(online(), count);
        assert.equal(result.refused, 0);
        assert.equal(result.joins, count * (cycle + 1));
        assert.ok(bots.every(instance => instance._connEpoch === cycle + 1));
        await until(loaded, '重连后区块恢复');
    } catch (error) {
        report('recovery-failed', {
            ...await command('history'), events, elapsedMs: Math.round(performance.now() - dropped),
            sessions: bots.map(instance => [instance._epoch, instance._connEpoch, instance.reconnectAttempts]),
            pending: bots.filter(instance => instance.reconnectTimer).length,
            connecting: bots.filter(instance => !instance._hasSpawned && instance.bot).length,
            exhausted: bots.filter(instance => instance._reconnectMode === 'exhausted').length,
            failed: bots.filter(instance => instance._fatalReason).length,
        });
        throw error;
    } finally {
        droppedAt = undefined;
        events.length = 0;
    }
    await wait(200);
    report('collected', await afterCollection(bots, previous));
}

async function main() {
    const args = [`--login-lag=${loginLag}`];
    if (values.terrain) args.push('--terrain');
    const server = fork(join(__dirname, 'loopbackServer.cjs'), args, { execArgv: [] });
    const receive = async () => {
        const cancel = new AbortController();
        const timeout = setTimeout(() => cancel.abort(), 10000);
        try {
            const [message] = await once(server, 'message', { signal: cancel.signal });
            return message;
        } finally {
            clearTimeout(timeout);
        }
    };
    const command = name => {
        const pending = receive();
        server.send(name);
        return pending;
    };
    try {
        const { port, version } = await receive();
        assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
        const start = performance.now();
        for (let index = 0; index < count; index++) {
            const username = `LocalBench${index}`;
            bots.push(new BotInstance({
                id: username, username, ownerId: 'fixture', host: '127.0.0.1', port, auth: 'offline', version,
                settings: { autoReconnect: true, reconnectDelay: 1, maxReconnectAttempts: 3 },
            }, broadcaster, () => {}, () => []));
            if (index % 5 === 4) await wait(80);
        }
        await until(() => online() === count && loaded(), '出生与区块加载', 30000);
        report('spawn', { online: online(), sectionsPerColumn: values.terrain ? 4 : 1, elapsedMs: Math.round(performance.now() - start) });
        for (; cycle <= rounds; cycle++) {
            await command('reset');
            if (!values.recovery) await exercise(command);
            const before = await command('stats');
            assert.equal(before.joins, count * cycle);
            if (!values['no-drop']) await recover(command);
        }
    } finally {
        stopTrace?.();
        for (const instance of bots) instance.stop();
        if (server.connected) server.disconnect();
        if (server.exitCode === null && server.signalCode === null) {
            const deadline = setTimeout(() => server.kill(), 4000);
            try { await once(server, 'exit'); } finally { clearTimeout(deadline); }
        }
    }
    assert.ok(bots.every(instance => !instance.bot && !instance.reconnectTimer && !instance.cleanupHooks.length));
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
