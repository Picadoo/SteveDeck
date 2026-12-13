// 性能与内存策略（纯函数，便于单测）：
// 1) 视距收敛：区块缓存是单只 bot 内存与解包 CPU 的最大头（short=8 半径=289 区块；tiny=6 半径=169 区块）。
//    改用数字视距：lite=2(25 区块，-85%)、低内存/云手机=3(49 区块，-83%)、常规=4(81 区块，-72%，64 格半径覆盖全部模块扫描与默认 3D 视角)。
// 2) 禁用未消费的高频 mineflayer 内置插件（particle/sound 每秒可触发上百次包对象分配；lite 假人额外禁用 20+ 玩法插件）。
// 3) 周期性裁剪超距区块：传送/切图/反作弊服有时漏发 unload_chunk，或 update_light 遗留空列，定期卸载防长跑内存慢涨。

const VIEW_DISTANCE_NAMED = {
    far: 12,
    normal: 10,
    short: 8,
    tiny: 6,
};

// 所有 bot 均可安全关闭的高频内置插件：
// - particle：world_particles 每秒可触发数百次 Particle.fromNetwork 分配，SteveDeck 从不听 bot.on('particle')
//   （particle_observer 直接听 bot._client.on('world_particles')，不受影响）。
// - sound：named_sound_effect/sound_effect 每次分配 Vec3 并连发两个事件，全工程无任何消费者。
const BASE_DISABLED_PLUGINS = {
    particle: false,
    sound: false,
};

// lite 假人（氛围组）只保留基础在线/移动/防挂机/背包/聊天/视角能力，关闭其余全部玩法插件以压低监听与内存开销。
const LITE_DISABLED_PLUGINS = {
    ...BASE_DISABLED_PLUGINS,
    anvil: false,
    bed: false,
    block_actions: false,
    book: false,
    boss_bar: false,
    breath: false,
    chest: false,
    command_block: false,
    craft: false,
    creative: false,
    digging: false,
    enchantment_table: false,
    explosion: false,
    fishing: false,
    furnace: false,
    generic_place: false,
    place_block: false,
    place_entity: false,
    rain: false,
    ray_trace: false,
    resource_pack: false,
    scoreboard: false,
    team: false,
    time: false,
    title: false,
    villager: false,
};

/**
 * 解析发往 mineflayer.createBot 的 viewDistance。
 * 用户显式配置（settings.viewDistance）优先；否则按模式收敛到最小够用半径。
 */
function resolveViewDistance(settings, env = process.env) {
    const raw = settings?.viewDistance;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 2) {
        return Math.floor(raw);
    }
    if (typeof raw === 'string' && raw.trim()) {
        return raw.trim();
    }
    if (settings?.lite) return 2;
    if (env?.MCBOT_LOW_MEMORY === '1') return 3;
    return 4;
}

/** 把视距配置（数字或命名）换算为整数区块半径，供超距区块裁剪计算阈值。 */
function effectiveChunkRadius(viewDistance) {
    if (typeof viewDistance === 'number' && Number.isFinite(viewDistance)) {
        return Math.max(2, Math.floor(viewDistance));
    }
    if (typeof viewDistance === 'string') {
        const key = viewDistance.trim().toLowerCase();
        if (VIEW_DISTANCE_NAMED[key] != null) return VIEW_DISTANCE_NAMED[key];
        const parsed = Number(key);
        if (Number.isFinite(parsed) && parsed >= 2) return Math.floor(parsed);
    }
    return 4;
}

/** 返回传给 mineflayer createBot({ plugins }) 的禁用插件表。 */
function disabledMineflayerPlugins(settings) {
    return settings?.lite ? { ...LITE_DISABLED_PLUGINS } : { ...BASE_DISABLED_PLUGINS };
}

function attachPlayerLookup(inst) {
    const bot = inst.bot;
    const original = bot?._playerFromUUID;
    if (typeof original !== 'function' || !bot.uuidToUsername) return;
    function lookup(uuid) {
        const name = bot.uuidToUsername?.[uuid];
        if (typeof name === 'string' && bot.players && Object.hasOwn(bot.players, name)) {
            const player = bot.players[name];
            if (player && player.uuid === uuid) return player;
        }
        return original.call(this, uuid);
    }
    bot._playerFromUUID = lookup;
    inst.cleanupHooks.push(() => {
        if (bot._playerFromUUID === lookup) bot._playerFromUUID = original;
    });
}

function attachServerViewDistance(inst) {
    const bot = inst.bot;
    const client = bot?._client;
    if (!client) return;
    const onDistance = packet => {
        const distance = packet?.viewDistance;
        if (bot.game && Number.isInteger(distance) && distance >= 2) {
            bot.game.serverViewDistance = distance;
        }
    };
    client.on('update_view_distance', onDistance);
    inst.cleanupHooks.push(() => client.removeListener('update_view_distance', onDistance));
}

/**
 * 裁剪超过 maxChunkDist（切比雪夫区块距离）的远距残留区块，防止长跑挂机内存慢涨。
 * 返回本次卸载的区块列数。
 */
function pruneDistantChunks(bot, maxChunkDist) {
    const pos = bot?.entity?.position;
    const columns = bot?.world?.async?.columns;
    if (!pos || !columns || typeof bot.world?.unloadColumn !== 'function') return 0;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return 0;
    const cx = Math.floor(pos.x / 16);
    const cz = Math.floor(pos.z / 16);
    const limit = Math.max(2, Math.floor(maxChunkDist || 7));
    let unloaded = 0;
    for (const key of Object.keys(columns)) {
        const comma = key.indexOf(',');
        if (comma <= 0) continue;
        const x = Number.parseInt(key.slice(0, comma), 10);
        const z = Number.parseInt(key.slice(comma + 1), 10);
        if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
        if (Math.max(Math.abs(x - cx), Math.abs(z - cz)) > limit) {
            try {
                bot.world.unloadColumn(x, z);
                unloaded++;
            } catch (_e) { /* ignore */ }
        }
    }
    return unloaded;
}

const IDLE_CHUNK_PRUNE_MS = 60_000;
const MAX_SERVER_VIEW_DISTANCE = 32;

function hasMovementInput(inst) {
    const controls = inst?.bot?.controlState;
    return !!(inst?._manualControlActive || controls?.forward || controls?.back || controls?.left || controls?.right);
}

function serverChunkRadius(bot) {
    const reported = bot?.game?.serverViewDistance;
    if (Number.isInteger(reported) && reported >= 2) return Math.min(MAX_SERVER_VIEW_DISTANCE, reported);
    const pos = bot?.entity?.position;
    const world = bot?.world;
    if (!Number.isFinite(pos?.x) || !Number.isFinite(pos?.z)) return 0;
    const cx = Math.floor(pos.x / 16);
    const cz = Math.floor(pos.z / 16);
    let confirmed = 0;
    let missingRadius = 0;
    try {
        if (typeof world?.getColumn !== 'function') return 0;
        for (let radius = 1; radius <= MAX_SERVER_VIEW_DISTANCE; radius++) {
            if (!world.getColumn(cx + radius, cz) && !world.getColumn(cx - radius, cz) &&
                !world.getColumn(cx, cz + radius) && !world.getColumn(cx, cz - radius)) {
                if (missingRadius) break;
                missingRadius = radius;
                continue;
            }
            if (!missingRadius || radius > missingRadius + 1) confirmed = radius;
        }
    } catch {
        return confirmed;
    }
    return confirmed;
}

function isChunkRetentionBusy(inst) {
    return Boolean(
        inst._viewerActive ||
        inst._viewerPort ||
        hasMovementInput(inst) ||
        inst.autoMineTask?.active ||
        inst.farmTask?.active ||
        inst.mobHunterTask?.active ||
        inst.followTask?.active ||
        inst._runningScript ||
        inst._customJs ||
        inst._rawTimer ||
        inst._lightWalkActive ||
        (inst._pathfinderLoaded && inst.bot?.pathfinder?.goal)
    );
}

/**
 * 判断 bot 当前是否处于可收紧远距区块缓存的静止挂机状态（仅只读检测，不触发 pathfinder 懒加载）。
 */
function isChunkPruningIdle(inst, now = Date.now(), idleMs = IDLE_CHUNK_PRUNE_MS) {
    if (!inst?.bot?.entity?.position) return false;
    if (isChunkRetentionBusy(inst)) return false;
    if (inst.config?.settings?.lite) return true;
    return typeof inst._chunkIdleSince === 'number' && inst._chunkIdleSince > 0 && (now - inst._chunkIdleSince) >= idleMs;
}

/**
 * 计算当前时刻的区块保留上限（切比雪夫区块距离）及客户端应声明的 viewDistance。
 */
function computeChunkPruneLimit(inst, now = Date.now(), env = process.env) {
    const baseRadius = Math.max(2, Number(inst?._viewDistanceRadius) || 4);
    const keepChunks = env?.MCBOT_DISABLE_IDLE_CHUNK_PRUNE === '1' || inst?.config?.settings?.keepChunks === true;
    const viewerOpen = inst?._viewerActive || inst?._viewerPort;
    if (viewerOpen || hasMovementInput(inst)) {
        const viewerRadius = viewerOpen ? Number(inst._viewerDistance) || 0 : 0;
        return {
            limit: Math.max(Math.max(baseRadius, viewerRadius) + 2, serverChunkRadius(inst.bot)),
            idle: false,
            targetViewDistance: keepChunks ? null : baseRadius,
        };
    }
    if (keepChunks) {
        return { limit: Math.max(baseRadius + 2, serverChunkRadius(inst?.bot)), idle: false, targetViewDistance: null };
    }
    if (isChunkPruningIdle(inst, now)) {
        const rawEnv = env?.MCBOT_IDLE_CHUNK_RADIUS;
        const parsedEnv = rawEnv != null && rawEnv !== '' ? Number(rawEnv) : NaN;
        const parsedIdleRadius = Number.isFinite(parsedEnv) && parsedEnv >= 2 && parsedEnv <= 4
            ? Math.floor(parsedEnv)
            : 2;
        const idleRadius = Math.min(baseRadius, parsedIdleRadius);
        const unreportedRadius = inst.bot.game?.serverViewDistance == null ? serverChunkRadius(inst.bot) : 0;
        return { limit: Math.max(idleRadius, unreportedRadius), idle: true, targetViewDistance: idleRadius };
    }
    return { limit: Math.max(baseRadius + 1, serverChunkRadius(inst?.bot)), idle: false, targetViewDistance: baseRadius };
}

/** 清理 bot 时卸载其全部区块列，释放 prismarine-chunk 底层大块缓冲区。 */
function unloadAllChunks(bot) {
    const columns = bot?.world?.async?.columns;
    if (!columns || typeof bot.world?.unloadColumn !== 'function') return 0;
    let unloaded = 0;
    for (const key of Object.keys(columns)) {
        const comma = key.indexOf(',');
        if (comma <= 0) continue;
        const x = Number.parseInt(key.slice(0, comma), 10);
        const z = Number.parseInt(key.slice(comma + 1), 10);
        if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
        try {
            bot.world.unloadColumn(x, z);
            unloaded++;
        } catch (_e) { /* ignore */ }
    }
    return unloaded;
}

module.exports = {
    BASE_DISABLED_PLUGINS,
    LITE_DISABLED_PLUGINS,
    IDLE_CHUNK_PRUNE_MS,
    resolveViewDistance,
    effectiveChunkRadius,
    disabledMineflayerPlugins,
    attachPlayerLookup,
    attachServerViewDistance,
    pruneDistantChunks,
    isChunkRetentionBusy,
    isChunkPruningIdle,
    computeChunkPruneLimit,
    unloadAllChunks,
};
