// 底层封包降噪过滤器（Route A 高频包 CPU/内存优化）：
// 在 bot._client.emit 入口处拦截高消耗且当前模式不需要的服务器数据包，
// 避免 mineflayer 插件反复构造对象、分配空区块或派发无人消费的事件。
//
// 两大安全规则（100% 不影响机器人正常操作与传送）：
//  1) 所有号：未开 3D 视角时丢弃指向「未加载区块」的 update_light 包（防 blocks.js 分配 150-300KB 空幽灵 Chunk）；
//     开启 3D 视角时放行 update_light（兼容 MC 1.14–1.17 先发 update_light 再发 map_chunk 的时序，避免区块渲染变黑）；
//     lite 假人未开 3D 视角时直接丢弃全部 update_light。
//  2) lite 假人（且未开 3D 视角时）：丢弃主城高频他者实体移动/转头/动画/装备/元数据/速度/经验球/天气/粒子/音效包，
//     同时完整保留自身实体的击退/传送、玩家列表(ping)、背包、聊天、心跳与全部方块/区块包。
//     一旦用户对假人打开 3D 视角（_viewerPort 非空），自动放行实体包与光照包（注：期间已存在的他者实体在下次
//     收到完整 teleport/重刷前可能短暂停留在旧坐标）。

const LITE_ALWAYS_DROP = new Set([
    'world_particles',
    'named_sound_effect',
    'sound_effect',
    'spawn_entity_experience_orb',
    'spawn_entity_weather',
]);

const LITE_OTHER_ENTITY_DROP = new Set([
    'rel_entity_move',
    'entity_look',
    'entity_move_look',
    'entity_teleport',
    'sync_entity_position',
    'entity_head_rotation',
    'animation',
    'entity_equipment',
    'entity_status',
    'entity_effect',
    'remove_entity_effect',
    'entity_metadata',
    'entity_velocity',
]);

/**
 * 纯判定函数：是否应拦截该 client 封包事件。
 */
function shouldDropClientPacket(inst, event, packet) {
    if (typeof event !== 'string') return false;
    const isLite = !!inst?.config?.settings?.lite;
    if (event !== 'update_light' && (!isLite || event === 'packet' || event === 'raw' || event.startsWith('raw.'))) return false;
    const viewerOpen = !!(inst?._viewerActive || inst?._viewerPort);

    if (event === 'update_light') {
        // 3D 视角打开时放行全部光照，避免 MC 1.14–1.17「先 update_light 后 map_chunk」导致区块全黑
        if (viewerOpen) return false;
        if (isLite) return true;
        const world = inst?.bot?.world;
        if (
            world &&
            typeof world.getColumn === 'function' &&
            packet &&
            Number.isInteger(packet.chunkX) &&
            Number.isInteger(packet.chunkZ)
        ) {
            // 未加载的区块不接收孤立光照包，杜绝 blocks.js 分配幽灵空 Chunk 造成内存慢涨
            if (!world.getColumn(packet.chunkX, packet.chunkZ)) return true;
        }
        return false;
    }

    if (isLite && !viewerOpen) {
        if (LITE_ALWAYS_DROP.has(event)) return true;
        if (LITE_OTHER_ENTITY_DROP.has(event)) {
            const selfId = inst?.bot?.entity?.id;
            if (selfId != null && packet && packet.entityId !== selfId) return true;
        }
    }

    return false;
}

/**
 * 在 bot._client 上安装轻量 emit 包装；清理时自动还原。
 */
function attachPacketFilter(inst) {
    const client = inst?.bot?._client;
    if (!client || typeof client.emit !== 'function') return () => {};
    if (client._stevedeckPacketFiltered) return () => {};

    const origEmit = client.emit;
    let owner = inst;
    client._stevedeckPacketFiltered = true;
    function filteredEmit(...args) {
        if (shouldDropClientPacket(owner, args[0], args[1])) {
            return false;
        }
        return origEmit.apply(this, args);
    }
    client.emit = filteredEmit;

    const detach = () => {
        if (!owner) return;
        owner = null;
        if (client.emit === filteredEmit) client.emit = origEmit;
        delete client._stevedeckPacketFiltered;
    };
    inst.cleanupHooks = inst.cleanupHooks || [];
    inst.cleanupHooks.push(detach);
    return detach;
}

module.exports = {
    LITE_ALWAYS_DROP,
    LITE_OTHER_ENTITY_DROP,
    shouldDropClientPacket,
    attachPacketFilter,
};
