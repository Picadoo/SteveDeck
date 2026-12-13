const logger = require('../utils/logger');

const DEFAULT_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_ERROR = /^client timed out after (\d+) milliseconds$/;

function keepAliveTimeoutMs(proxy) {
    const seconds = proxy?.keepAliveTimeoutSec;
    return Number.isInteger(seconds) && seconds >= 30 && seconds <= 60
        ? seconds * 1000 : DEFAULT_TIMEOUT_MS;
}

function retryDelaySeconds(base, backoff, proxy, random = Math.random()) {
    const spread = keepAliveTimeoutMs(proxy) > DEFAULT_TIMEOUT_MS ? 0.1 : 0.2;
    return Math.max(2, base * backoff * (1 - spread + random * 2 * spread));
}

function attachPacketClock(instance, client) {
    const clock = { heartbeat: null, other: null, lastWarning: null };
    instance._packetClock = clock;
    const onPacket = (_payload, metadata) => {
        if (instance._packetClock !== clock) return;
        const now = Date.now();
        instance._lastServerPacketAt = now;
        if (metadata?.name !== 'keep_alive') {
            clock.other = now;
            return;
        }
        const previous = clock.heartbeat;
        clock.heartbeat = now;
        if (previous == null || now - previous < DEFAULT_TIMEOUT_MS) return;
        if (clock.lastWarning != null && now - clock.lastWarning < 300_000) return;
        clock.lastWarning = now;
        const message = `心跳已恢复，间隔 ${now - previous}ms，${connectionInfo(instance, now)}`;
        logger.warn(`[${instance.config.username}] ${message}`);
        instance.uiLog(message, { level: 'warn' });
    };
    client.on('packet', onPacket);
    instance.cleanupHooks.push(() => {
        client.removeListener('packet', onPacket);
        if (instance._packetClock === clock) instance._packetClock = null;
    });
}

function connectionInfo(instance, now) {
    const lastOther = instance._packetClock?.other;
    const age = lastOther == null ? '未收到' : `${Math.max(0, now - lastOther)}ms 前`;
    const ping = instance.bot?.player?.ping;
    const handshake = instance._proxyStatus?.handshakeMs;
    const route = instance._connectionProxy
        ? `代理建连 ${Number.isFinite(handshake) ? `${handshake}ms` : '未知'}` : '直连';
    return `普通包 ${age}，游戏延迟 ${Number.isFinite(ping) ? `${ping}ms` : '未知'}，${route}`;
}

function describeTimeout(instance, timeoutMs, heartbeat) {
    const now = Date.now();
    const previous = instance._timeoutHistory || [];
    const recent = previous.filter(at => at <= now && now - at < 3_600_000);
    recent.push(now);
    if (recent.length > 60) recent.shift();
    instance._timeoutHistory = recent;
    const lastHeartbeat = instance._packetClock?.heartbeat;
    const age = lastHeartbeat == null ? '未收到' : `${Math.max(0, now - lastHeartbeat)}ms 前`;
    const label = heartbeat ? '心跳超时' : '收包超时';
    return `${label}（${timeoutMs / 1000}s），心跳 ${age}，${connectionInfo(instance, now)}，近 1 小时超时 ${recent.length}${recent.length === 60 ? '+' : ''} 次`;
}

module.exports = { KEEP_ALIVE_ERROR, keepAliveTimeoutMs, retryDelaySeconds, attachPacketClock, describeTimeout };
