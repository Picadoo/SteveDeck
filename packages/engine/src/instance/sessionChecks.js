const logger = require('../utils/logger');
const { computeChunkPruneLimit, isChunkRetentionBusy, pruneDistantChunks } = require('../utils/perfPolicy');
const { describeTimeout } = require('./connectionHealth');
const { maintenance } = require('./maintenance');

function pruneChunks(instance) {
    const pos = instance.bot?.entity?.position;
    if (!pos) return;
    const now = Date.now();
    const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    if (isChunkRetentionBusy(instance) || key !== instance._chunkLastBlockKey || !instance._chunkIdleSince) {
        instance._chunkIdleSince = now;
        instance._chunkLastBlockKey = key;
    }
    const plan = computeChunkPruneLimit(instance, now);
    if (plan.idle && plan.targetViewDistance != null &&
        plan.targetViewDistance < (instance._appliedViewDistance || instance._viewDistanceRadius || 4)) {
        instance.applyClientViewDistance(plan.targetViewDistance);
        instance._chunkRetentionShrunk = true;
    } else if (!plan.idle && instance._chunkRetentionShrunk) {
        instance.restoreChunkRetention();
    }
    pruneDistantChunks(instance.bot, plan.limit);
}

function checkSilence(instance) {
    if (!instance._hasSpawned || !instance.bot || instance.isExplicitlyQuitting ||
        instance.config.settings?.autoReconnect === false) return;
    const lastAt = instance._lastServerPacketAt || instance.spawnedAt || 0;
    if (lastAt <= 0 || Date.now() - lastAt < 60_000) return;
    if (!instance._lastDisconnectReason || instance._lastDisconnectReason.reason === 'error') {
        const detail = describeTimeout(instance, 60_000, false);
        logger.warn(`[${instance.config.username}] ${detail}`);
        logger.flush();
        instance.uiLog(`⚠️ ${detail}`, { level: 'warn', important: true });
        instance._lastDisconnectReason = { reason: 'timeout', detail };
    }
    instance.cleanup();
    instance.handleReconnect();
    instance.io.to(instance._room).to('admin').emit('status', {
        user: instance.config.username, ownerId: instance.config.ownerId, online: false,
    });
}

function attachSessionChecks(instance) {
    maintenance.every(instance, 'status', 2000, () => instance.updateStatus());
    maintenance.every(instance, 'chunks', 30_000, () => pruneChunks(instance));
    maintenance.every(instance, 'silence', 20_000, () => checkSilence(instance));
}

module.exports = { attachSessionChecks };
