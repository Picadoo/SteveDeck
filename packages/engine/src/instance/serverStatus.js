const dns = require('node:dns');
const net = require('node:net');

const pending = new Map();

function createClient(protocol, version) {
    const info = require('minecraft-data')(version || protocol.defaultVersion)?.version;
    if (!info?.minecraftVersion) throw Error('未知游戏版本');
    return { client: new protocol.Client(false, info.minecraftVersion), protocolVersion: info.version };
}

function requestStatus(protocol, destination, version, proxy, finish) {
    let client;
    let protocolVersion;
    let closed = false;
    const timer = setTimeout(() => finish(null), 4000);
    const close = () => {
        closed = true;
        clearTimeout(timer);
        client?.socket?.destroy();
    };
    const fail = () => finish(null);
    const dial = (host, port) => {
        if (closed) return;
        try {
            destination.host = host;
            destination.port = port;
            client.setSocket(net.connect(port, host));
        } catch {
            fail();
        }
    };
    try {
        try {
            ({ client, protocolVersion } = createClient(protocol, version));
        } catch (error) {
            if (!version) throw error;
            ({ client, protocolVersion } = createClient(protocol));
        }
        client.on('error', fail);
        client.once('end', fail);
        client.once('server_info', packet => {
            if (closed) return;
            try {
                const result = JSON.parse(packet.response);
                finish(result && typeof result === 'object' && !Array.isArray(result) ? result : null);
            } catch {
                fail();
            }
        });
        client.once('connect', () => {
            if (closed) return;
            try {
                client.write('set_protocol', {
                    protocolVersion, serverHost: destination.host, serverPort: destination.port, nextState: 1,
                });
                client.state = protocol.states.STATUS;
                client.write('ping_start', {});
            } catch {
                fail();
            }
        });
        const { host, port } = destination;
        if (proxy) {
            require('../utils/botProxy').proxyOptions(proxy, destination, () => !closed).connect(client);
        } else if (port === 25565 && !net.isIP(host) && host !== 'localhost') {
            dns.resolveSrv(`_minecraft._tcp.${host}`, (error, records) => {
                if (closed) return;
                if (error || !records?.length) dial(host, port);
                else dial(records[0].name, records[0].port);
            });
        } else {
            dial(host, port);
        }
    } catch {
        fail();
    }
    return close;
}

function serverStatus(instance, protocol) {
    const { host, port = 25565, version } = instance.config;
    const proxy = instance._connectionProxy;
    const requested = version && version !== 'auto' ? version : undefined;
    const destination = { host, port: port || 25565 };
    const key = proxy ? null : JSON.stringify([host, destination.port, requested]);
    let entry = key && pending.get(key);
    const first = !entry;
    if (first) {
        entry = { waiters: new Set(), close: null };
        if (key) pending.set(key, entry);
    }
    const hooks = instance.cleanupHooks;
    let cancel;
    const release = () => {
        if (key && pending.get(key) === entry) pending.delete(key);
        entry.close?.();
    };
    return new Promise(resolve => {
        cancel = () => {
            if (!entry.waiters.delete(resolve)) return;
            if (!entry.waiters.size) release();
            resolve(null);
        };
        hooks?.push(cancel);
        entry.waiters.add(resolve);
        if (!first) return;
        entry.close = requestStatus(protocol, destination, requested, proxy, result => {
            if (!entry.waiters.size) return;
            release();
            for (const waiter of entry.waiters) waiter(result);
            entry.waiters.clear();
        });
        if (!entry.waiters.size) entry.close();
    }).finally(() => {
        const index = hooks?.indexOf(cancel);
        if (index >= 0) hooks.splice(index, 1);
    });
}

module.exports = { serverStatus };
