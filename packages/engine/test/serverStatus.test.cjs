const assert = require('node:assert/strict');
const dns = require('node:dns');
const net = require('node:net');
const { once } = require('node:events');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
require('tsx/cjs');
const { mixin, fml } = require('../src/instance/forge');
const botProxy = require('../src/utils/botProxy');

const status = {
    version: { name: '1.12.2', protocol: 340 },
    modinfo: { type: 'FML', modList: [{ modid: 'example', version: '1' }] },
};

async function fixture(context) {
    const requests = [];
    const connections = new Set();
    const server = net.createServer(socket => {
        connections.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => connections.delete(socket));
        let input = Buffer.alloc(0);
        socket.on('data', data => {
            input = Buffer.concat([input, data]);
            if (input.length < input[0] + 3 || requests.includes(socket)) return;
            requests.push(socket);
            server.emit('request', socket);
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    context.after(async () => {
        for (const socket of connections) socket.destroy();
        await new Promise(resolve => server.close(resolve));
    });
    const instance = (version = '1.12.2') => ({
        ...mixin, cleanupHooks: [], config: { host: '127.0.0.1', port: server.address().port, version },
    });
    function reply(socket, response = JSON.stringify(status)) {
        const body = fml.vStr(response);
        socket.write(Buffer.concat([fml.vInt(body.length + 1), Buffer.from([0]), body]));
    }
    return { instance, requests, server, reply };
}

test('50 号同服并发探测共用一次状态请求，模组表独立，后续请求不复用旧数据', { timeout: 8000 }, async context => {
    const { instance, requests, server, reply } = await fixture(context);
    const accounts = Array.from({ length: 50 }, () => instance());
    server.on('request', socket => reply(socket));
    const results = await Promise.all(accounts.map(account => account.probeForgeServer()));
    assert.equal(requests.length, 1);
    assert.ok(accounts.every(account => account.cleanupHooks.length === 0));
    assert.equal(results[0].detectedVersion, '1.12.2');
    assert.equal(results[0].pingProtocol, 340);
    assert.equal(results[0].isForge, true);
    results[0].mods[0].modid = 'changed';
    assert.deepEqual(results[1].mods, [{ modid: 'example', version: '1' }]);
    assert.deepEqual(await accounts[0].pingForgeMods(), results[1].mods);
    assert.equal(requests.length, 2);
});

test('状态返回后不等待 pong，不在连接已关闭后启动第二个关闭定时器', { timeout: 5000 }, async context => {
    const { instance, server, reply } = await fixture(context);
    const durations = [];
    const timeout = global.setTimeout;
    context.mock.method(global, 'setTimeout', (callback, ms, ...args) => {
        durations.push(ms);
        return timeout(callback, ms, ...args);
    });
    server.on('request', socket => {
        reply(socket);
        socket.end();
    });
    const result = await instance('unknown-version').probeForgeServer();
    assert.equal(result.pingVersionName, '1.12.2');
    await nextTurn();
    assert.equal(durations.includes(1000), false);
    assert.equal(durations.includes(30000), false);
});

test('停止单号不影响同批等待者，最后一号停止会立即断开且新请求可以重新发出', { timeout: 5000 }, async context => {
    const { instance, requests, server, reply } = await fixture(context);
    const first = instance();
    const second = instance();
    const received = once(server, 'request');
    const pending = first.probeForgeServer();
    const other = second.probeForgeServer();
    const [socket] = await received;
    for (const cleanup of first.cleanupHooks) cleanup();
    assert.equal(await pending, null);
    reply(socket);
    assert.equal((await other).isForge, true);
    const receivedAgain = once(server, 'request');
    const cancelled = first.probeForgeServer();
    const [cancelSocket] = await receivedAgain;
    const closed = once(cancelSocket, 'close');
    for (const cleanup of first.cleanupHooks) cleanup();
    assert.equal(await cancelled, null);
    await closed;
    assert.deepEqual(first.cleanupHooks, []);
    server.on('request', peer => reply(peer));
    assert.equal((await first.probeForgeServer()).isForge, true);
    assert.equal(requests.length, 3);
});

test('不同版本、端口与代理不共用探测，代理失败不回退直连', { timeout: 5000 }, async context => {
    const first = await fixture(context);
    const second = await fixture(context);
    for (const item of [first, second]) item.server.on('request', peer => item.reply(peer));
    const direct = first.instance();
    const proxy = { ...first.instance(), _connectionProxy: {} };
    let tunneled = 0;
    context.mock.method(botProxy, 'proxyOptions', profile => profile ? {
        connect(client) { tunneled++; client.emit('error', new Error('offline')); },
    } : {});
    const results = await Promise.all([direct, first.instance('auto'), second.instance(), proxy, proxy]
        .map(account => account.probeForgeServer()));
    assert.deepEqual(results.map(result => result?.isForge ?? null), [true, true, true, null, null]);
    assert.equal(first.requests.length, 2);
    assert.equal(second.requests.length, 1);
    assert.equal(tunneled, 2);
});

test('状态响应损坏或远端提前结束会返回空结果，下一次可重新探测', { timeout: 5000 }, async context => {
    const { instance, server, reply } = await fixture(context);
    const account = instance();
    server.once('request', socket => reply(socket, '{'));
    assert.equal(await account.probeForgeServer(), null);
    server.once('request', socket => socket.end());
    assert.equal(await account.probeForgeServer(), null);
    server.once('request', socket => reply(socket));
    assert.equal((await account.probeForgeServer()).isForge, true);
    assert.equal(account.cleanupHooks.length, 0);
});

test('SRV 重定向保持原有端口规则，超时后的解析回调不得重开连接', { timeout: 5000 }, async context => {
    const { instance, server, reply, requests } = await fixture(context);
    const account = instance();
    const target = { name: '127.0.0.1', port: account.config.port };
    account.config.host = 'example.invalid';
    account.config.port = 25565;
    let resolve;
    context.mock.method(dns, 'resolveSrv', (name, callback) => {
        assert.equal(name, '_minecraft._tcp.example.invalid');
        resolve = callback;
    });
    server.once('request', socket => reply(socket));
    const first = account.probeForgeServer();
    resolve(null, [target]);
    assert.equal((await first).isForge, true);
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = account.probeForgeServer();
    context.mock.timers.tick(4000);
    assert.equal(await pending, null);
    const connect = context.mock.method(net, 'connect', () => { throw Error('unexpected connection'); });
    resolve(null, [target]);
    assert.equal(connect.mock.callCount(), 0);
    assert.equal(requests.length, 1);
    assert.deepEqual(account.cleanupHooks, []);
});
