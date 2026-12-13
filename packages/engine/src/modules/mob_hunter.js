const Vec3 = require('vec3');
const { createTaskRun, watchWorld, clearOwnedGoal, manualKeyHeld } = require('../utils/taskRun');
const { ensureMonitorKey } = require('../utils/monitorParse');
const { entityList } = require('../utils/entityList');
const initialKills = () => 0;

module.exports = (botInstance) => {
    const bot = botInstance.bot;
    const { goals, Movements } = require('mineflayer-pathfinder');

    // 缓存 mcData，兼容 1.12.2（无 bot.registry）和 1.13+
    const getMcData = () => botInstance.getMcData(); // 复用实例级单例缓存

    // 创建 Movements：使用 fresh=true 独立实例，避免覆写 canDig/canPlace 污染 botInstance._cachedMovements 共享缓存
    const createMovements = () => {
        try {
            if (typeof botInstance.makeMovements === 'function') return botInstance.makeMovements(true);
        } catch (_e) { /* 回退到默认构造 */ }
        try {
            return new Movements(bot, bot.registry || getMcData());
        } catch (_e) {
            return new Movements(bot, getMcData());
        }
    };

    const task = botInstance.mobHunterTask = {
        active: false,
        mode: 'keyword',
        keywords: [],
        // 黑名单只在「全部怪物」模式下生效：名字含这些词的不打。
        // 默认保护村民/傀儡/宠物——盔甲架、掉落物、展示框那些本来就按实体类型过滤了，不用写在这。
        blacklist: ['villager', 'iron_golem', 'snow_golem', 'wolf', 'cat', 'parrot', 'allay'],
        huntArea: null,
        returnPoint: null,
        safetyEnabled: true,
        playerDetectRadius: 16,
        attackRange: 4.5,
        chaseTimeout: 10000,
        canDig: false,
        canPlace: false,
        autoReturnOnDeath: true,
        stopOnDeath: false,
        maxDeaths: 0,
        currentTarget: null,
        singleTargetFocus: false,
        preferredTargetId: null,
        lastPosition: null,
        isDead: false,
        pausedByPlayer: false,
        stats: { kills: {}, totalKills: 0, deaths: 0, startTime: null, playersDetected: 0 },
        timer: null,
        safetyCheckTimer: null
    };

    // ===== 反作弊 / 拉扯 / 共存 状态 =====
    const ATTACK_BASE = 620;          // 基础攻击间隔 ms（适配 1.9+ 攻击冷却）
    const ATTACK_JITTER = 90;         // 间隔抖动幅度 ms
    const REACTION_MIN = 180;         // 锁定后最小反应延迟 ms
    const REACTION_RANGE = 220;       // 反应延迟随机区间 ms
    const KITE_OFFSET_NEAR = 0.9;     // 距离 < range - 此值 → 后撤
    const KITE_OFFSET_FAR = 0.3;      // 追击目标距离 = range - 此值
    const COMPETE_RADIUS = 8;         // 其他玩家此距离内的怪不抢
    const PLAYER_INDEX_THRESHOLD = 16;
    const PLAYER_CACHE_TTL = 150;
    const HURT_BY_PLAYER_TTL = 5000;  // 被玩家打过的怪冷却 ms
    const RESUME_COOLDOWN_MIN = 5000; // 玩家离开后恢复冷启动下限
    const RESUME_COOLDOWN_RANGE = 5000;
    const IDLE_SCAN_MIN = 3000;
    const IDLE_SCAN_RANGE = 4000;
    const DAMAGE_HISTORY_TTL = 30000;
    const KILL_CREDIT_WINDOW = 1500;  // 实体消失前 N ms 内打过才算击杀
    const KILL_CREDIT_DISTANCE = 5;

    let lastAttackAt = 0;
    let attackCooldown = ATTACK_BASE;
    let targetAcquiredAt = 0;
    let ownedGoal;
    let backing = false;
    let returnTimer;
    let awaitingSpawn = false;
    let run;
    let fixedTargetId = null;
    let skippedTarget;
    let skipUntil = 0;
    let cachedMovements = null;
    let cycleRunning;
    let resumeAfter = 0;
    let lastIdleScanAt = 0;
    let hunterListenersAttached = false;
    let noTargetSince = 0;  // 连续找不到目标的起点（诊断用）
    let lastDiagAt = 0;     // 上次诊断播报时间
    const damageHistory = new Map(); // id -> { lastHitAt, lastDistance, name, hurtByPlayerAt }

    const emitLog = (msg) => botInstance.uiLog(msg);
    const live = owner => owner?.current() && task.active && botInstance.mobHunterTask === task;
    const ready = owner => live(owner) && bot.entity?.position && !task.isDead && !task.pausedByPlayer
        && !botInstance.isBodyBusy?.();

    // 洗码/名牌解析/全息联想：共享实现见 utils/entityName.js（follow 同用，不再各拷一份）
    const {
        stripMcCodes: stripCodes,
        entityDisplayName,
        isArmorStand,
        HologramIndex,
        hologramNameFor: hologramNameIn,
    } = require('../utils/entityName');

    const targetTerms = () => {
        if (task.mode === 'keyword') {
            return (task.keywords || []).map(term => stripCodes(term).toLowerCase().trim());
        }
        return task.blacklist.map(term => stripCodes(term).toLowerCase());
    };

    const matchesTerms = (name, terms) => {
        if (!terms.length) return false;
        const lowerName = (name.includes('§') ? stripCodes(name) : name).toLowerCase();
        return terms.some(term => lowerName.includes(term));
    };

    const MAX_CACHED_NAME_LENGTH = 1024;
    let metadataNames = new WeakMap();
    const getEntityDisplayName = (entity) => {
        let raw;
        try { raw = entity.metadata?.[2]; } catch {
            metadataNames.delete(entity);
            return entityDisplayName(Object.create(entity, { metadata: { value: undefined } }), 'unknown');
        }
        const cached = metadataNames.get(entity);
        if (cached && cached.raw === raw) return cached.name;
        if (cached) metadataNames.delete(entity);
        if (typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_CACHED_NAME_LENGTH) {
            const name = entityDisplayName({ metadata: { 2: raw } });
            if (name) {
                if (name.length <= MAX_CACHED_NAME_LENGTH) metadataNames.set(entity, { raw, name });
                return name;
            }
        }
        return entityDisplayName(entity, 'unknown');
    };

    // RPG 服全息名牌：怪物名字常挂在头顶的隐形盔甲架上，怪本体没有 CustomName。
    // 每轮扫描先收集带名字的盔甲架，匹配关键词时把「头顶 1.6 格半径内、脚下到 3.2 格高」
    // 的名牌文字也算进该怪的名字——否则按显示名填关键词永远「无目标」。
    const holograms = new HologramIndex();
    const currentHologram = (entity) => hologramNameIn(entity, holograms.stands);

    const isEligible = (entity) => {
        if (!entity?.position || entity === bot.entity || entity.isValid === false || entity.health <= 0) return false;
        if (entity === skippedTarget && Date.now() < skipUntil) return false;
        if (entity.type === 'player' || entity.type === 'object' ||
            entity.type === 'orb' || entity.type === 'other') return false;
        if (task.singleTargetFocus && task.preferredTargetId !== null && entity.id !== task.preferredTargetId) return false;
        return task.mode === 'keyword' || (task.mode === 'all_mobs' && !entity.username);
    };

    const matchesTargetName = (entity, terms, lookup) => {
        const keywordMode = task.mode === 'keyword';
        if (!terms.length) return !keywordMode;
        if (matchesTerms(getEntityDisplayName(entity), terms)) return keywordMode;
        const holo = lookup?.(entity);
        return holo && matchesTerms(holo, terms) ? keywordMode : !keywordMode;
    };

    const isValidTarget = (entity, hologramNameFor = currentHologram) =>
        isEligible(entity) && !isArmorStand(entity) && matchesTargetName(entity, targetTerms(), hologramNameFor);

    const isInHuntArea = (position) => {
        const area = botInstance.mobHunterTask.huntArea;
        if (!area) return true;
        try {
            if (area.center && area.radius) {
                return position.distanceTo(new Vec3(area.center.x, area.center.y, area.center.z)) <= area.radius;
            }
            if (area.x1 !== undefined) {
                return position.x >= area.x1 && position.x <= area.x2 &&
                       position.z >= area.z1 && position.z <= area.z2 &&
                       position.y >= area.y1 && position.y <= area.y2;
            }
        } catch (_e) {}
        return true;
    };

    const findNearbyPlayers = () => {
        if (!bot.entity) return [];
        const radius = botInstance.mobHunterTask.playerDetectRadius;
        const out = [];
        for (const e of entityList(bot.entities)) {
            if (e.type !== 'player' || e.username === bot.username) continue;
            try {
                if (bot.entity.position.distanceTo(e.position) <= radius) out.push(e);
            } catch (_err) {}
        }
        return out;
    };

    // ===== 反作弊辅助 =====
    const computeAttackDelay = () => {
        // 近似高斯：两次 random 求和减 1 → [-1,1] 偏向 0
        const jitter = (Math.random() + Math.random() - 1) * ATTACK_JITTER;
        let delay = ATTACK_BASE + jitter;
        if (Math.random() < 0.015) delay += 180; // 偶发漏点
        return Math.max(480, delay);
    };

    const aimWithJitter = (owner, entity) =>
        owner.wait(() => {
            const h = entity.height || 1.8;
            const yOff = h * (0.78 + (Math.random() - 0.5) * 0.1);
            const xJ = (Math.random() - 0.5) * 0.16;
            const zJ = (Math.random() - 0.5) * 0.16;
            return bot.lookAt(entity.position.offset(xJ, yOff, zJ), false);
        }, 3000, '转向');

    const hasLineOfSight = (entity) => {
        try {
            if (!bot.world?.raycast) return true;
            const eye = bot.entity.position.offset(0, (bot.entity.height || 1.8) * 0.9, 0);
            const target = entity.position.offset(0, (entity.height || 1.8) * 0.5, 0);
            const dir = target.minus(eye);
            const dist = dir.norm();
            if (dist < 0.5) return true;
            const hit = bot.world.raycast(eye, dir.scaled(1 / dist), Math.min(dist, 6));
            return !hit;
        } catch (_e) { return true; }
    };

    // ===== Movements 缓存 =====
    const getMovements = () => {
        if (!cachedMovements) {
            cachedMovements = createMovements();
            cachedMovements.canDig = botInstance.mobHunterTask.canDig;
            cachedMovements.canPlace = botInstance.mobHunterTask.canPlace;
        }
        return cachedMovements;
    };
    const invalidateMovements = () => { cachedMovements = null; };

    const setGoal = (key, goal, dynamic = false) => {
        if (botInstance._activeLightWalk) return;
        const pathfinder = bot.pathfinder;
        if (!pathfinder) return;
        if (pathfinder.goal && pathfinder.goal !== ownedGoal?.goal) return;
        if (ownedGoal?.key === key && pathfinder.goal === ownedGoal.goal) return;
        pathfinder.setMovements(getMovements());
        ownedGoal = { key, goal, pathfinder };
        pathfinder.setGoal(goal, dynamic);
    };

    const setKiteGoal = (entity, distance) => setGoal(entity, new goals.GoalFollow(entity, distance), true);
    const setReturnGoal = point => {
        const coords = [point.x, point.y, point.z].map(Math.floor);
        setGoal(coords.join(','), new goals.GoalBlock(...coords));
    };
    const clearGoal = () => {
        const previous = ownedGoal;
        ownedGoal = null;
        if (previous) clearOwnedGoal(previous.pathfinder, previous.goal);
    };

    const releaseBack = () => {
        if (!backing) return;
        backing = false;
        if (manualKeyHeld(botInstance, 'back')) return;
        try { bot.setControlState('back', false); } catch {}
    };

    const forgetTarget = () => {
        task.currentTarget = null;
        task.preferredTargetId = fixedTargetId;
        holograms.truncate(0);
        releaseBack();
        clearGoal();
    };

    const idleScan = () => {
        const now = Date.now();
        if (now - lastIdleScanAt < IDLE_SCAN_MIN + Math.random() * IDLE_SCAN_RANGE) return;
        lastIdleScanAt = now;
        try {
            const yawDelta = (Math.random() - 0.5) * Math.PI * 0.6; // ±54°
            const newYaw = bot.entity.yaw + yawDelta;
            const pitch = (Math.random() - 0.5) * 0.3;
            Promise.resolve(bot.look(newYaw, pitch, false)).catch(() => {});
        } catch (_e) {}
    };

    // ===== 选目标（含共存过滤） =====
    const indexPlayers = players => {
        const cells = new Map();
        const halfCell = COMPETE_RADIUS + 1;
        const cellSize = 2 * halfCell;
        for (const position of players) {
            const cellX = Math.floor((position.x - halfCell) / cellSize);
            const cellZ = Math.floor((position.z - halfCell) / cellSize);
            for (let offsetX = 0; offsetX <= 1; offsetX++) {
                for (let offsetZ = 0; offsetZ <= 1; offsetZ++) {
                    const key = `${cellX + offsetX},${cellZ + offsetZ}`;
                    const bucket = cells.get(key);
                    if (bucket) bucket.push(position);
                    else cells.set(key, [position]);
                }
            }
        }
        return position => cells.get(`${Math.floor(position.x / cellSize)},${Math.floor(position.z / cellSize)}`);
    };

    const isContested = (point, players) => {
        if (!players) return false;
        for (const position of players) {
            if (Math.abs(position.x - point.x) > COMPETE_RADIUS || Math.abs(position.z - point.z) > COMPETE_RADIUS) continue;
            if (position.distanceTo(point) <= COMPETE_RADIUS) return true;
        }
        return false;
    };

    const targetHealth = entity => {
        try {
            const value = entity.health ?? entity.metadata?.[7] ?? entity.metadata?.[6];
            return Number.isFinite(value) && value > 0 ? value : Infinity;
        } catch { return Infinity; }
    };

    const findBestTarget = () => {
        if (!bot.entity) return null;
        const now = Date.now();
        const maxDistance = task.singleTargetFocus ? 64 : 32;
        const myPos = bot.entity.position;

        const entities = entityList(bot.entities);
        const terms = targetTerms();
        const players = [];
        const candidates = [];
        let standCount = 0;
        let matchingStand = false;
        for (const entity of entities) {
            if (!entity?.position) continue;
            if (entity.type === 'player' && entity.username !== bot.username) players.push(entity.position);
            if (isArmorStand(entity)) {
                const name = getEntityDisplayName(entity);
                if (!name || name === 'unknown' || /armor.?stand/i.test(name)) continue;
                holograms.setStand(standCount++, entity.position, name);
                matchingStand ||= matchesTerms(name, terms);
            } else if (isEligible(entity)) candidates.push(entity);
        }
        holograms.truncate(standCount);

        const lookup = matchingStand && candidates.length ? holograms.getLookup() : null;
        let nearbyPlayers;
        let playerChecks = 0;
        let best = null;
        let bestHealth;
        let bestDistance;
        for (const entity of candidates) {
            const distance = myPos.distanceTo(entity.position);
            if (distance > maxDistance) continue;
            const current = task.currentTarget && entity.id === task.currentTarget.id;
            if (!current && best && !task.singleTargetFocus && !(distance < bestDistance)) continue;
            if (!isInHuntArea(entity.position)) continue;
            const damage = damageHistory.get(entity.id);
            if (damage?.entity === entity && damage.hurtByPlayerAt && now - damage.hurtByPlayerAt < HURT_BY_PLAYER_TTL) continue;
            if (!matchesTargetName(entity, terms, lookup)) continue;
            if (players.length) {
                if (players.length > PLAYER_INDEX_THRESHOLD && ++playerChecks === PLAYER_INDEX_THRESHOLD) {
                    nearbyPlayers = indexPlayers(players);
                }
                if (isContested(entity.position, nearbyPlayers ? nearbyPlayers(entity.position) : players)) continue;
            }
            if (current) return entity;
            if (best && task.singleTargetFocus) {
                bestHealth ??= targetHealth(best);
                const health = targetHealth(entity);
                const order = health - bestHealth || distance - bestDistance;
                if (!(order < 0)) continue;
                bestHealth = health;
            }
            best = entity;
            bestDistance = distance;
        }
        if (!best) diagnoseNoTarget(entities);
        else if (task.singleTargetFocus) task.preferredTargetId = best.id;
        return best;
    };

    // ===== 攻击（拉扯环 + 反作弊） =====
    const attackTarget = async (owner, entity) => {
        if (!ready(owner) || bot.entities[entity.id] !== entity) return false;

        const now = Date.now();

        // 反应延迟：刚锁定不立刻动手；期间已开始平滑转头
        const reactionMs = REACTION_MIN + Math.random() * REACTION_RANGE;
        if (now - targetAcquiredAt < reactionMs) {
            await aimWithJitter(owner, entity);
            return false;
        }

        const distance = bot.entity.position.distanceTo(entity.position);
        const range = task.attackRange;
        const idealNear = range - KITE_OFFSET_NEAR;
        const followDist = range - KITE_OFFSET_FAR;

        // 太近 → 后撤
        if (!task.singleTargetFocus && distance < idealNear) {
            clearGoal();
            if (botInstance._activeLightWalk || (botInstance._pathfinderLoaded !== false && bot.pathfinder?.goal)) {
                releaseBack();
                return false;
            }
            try {
                if (!backing && !bot.getControlState?.('back')) {
                    bot.setControlState('back', true);
                    backing = true;
                }
            } catch (_e) {}
            await aimWithJitter(owner, entity);
            return false;
        }
        // 进入打击窗口前先放开后撤
        releaseBack();

        // 太远 → 让 pathfinder 接近
        if (distance > range || !hasLineOfSight(entity)) {
            if (now - targetAcquiredAt >= task.chaseTimeout) {
                skippedTarget = entity;
                skipUntil = now + 5000;
                forgetTarget();
                return false;
            }
            setKiteGoal(entity, followDist);
            return false;
        }

        // 在打击窗口 → 停 pathfinder（防止一直推进贴脸）
        clearGoal();

        // 攻击冷却：等冷却时偶尔微调瞄准，模拟手部微动
        if (now - lastAttackAt < attackCooldown) {
            if (Math.random() < 0.35) await aimWithJitter(owner, entity);
            return false;
        }

        // 平滑瞄准（await 让视角到位再 attack，类人）
        await aimWithJitter(owner, entity);

        // 攻击瞬间确认实体仍在
        if (!ready(owner) || task.currentTarget !== entity || bot.entities[entity.id] !== entity
            || !isValidTarget(entity) || !isInHuntArea(entity.position) || !isInHuntArea(bot.entity.position)
            || !(bot.entity.position.distanceTo(entity.position) <= task.attackRange) || !hasLineOfSight(entity)
            || (task.safetyEnabled && findNearbyPlayers().length)) return false;
        await owner.wait(() => bot.attack(entity), 3000, '攻击');
        if (!ready(owner) || task.currentTarget !== entity || bot.entities[entity.id] !== entity) return false;

        // 记录命中（死亡判定用）
        targetAcquiredAt = Date.now();
        const prior = damageHistory.get(entity.id);
        const rec = prior?.entity === entity ? prior : { entity };
        rec.lastHitAt = Date.now();
        rec.lastDistance = distance;
        rec.name = getEntityDisplayName(entity);
        damageHistory.set(entity.id, rec);

        lastAttackAt = Date.now();
        attackCooldown = computeAttackDelay();
        return true;
    };

    // ===== 击杀结算 =====
    const creditKillIfRecent = (id) => {
        const rec = damageHistory.get(id);
        if (!rec?.lastHitAt) { damageHistory.delete(id); return; }
        const recent = Date.now() - rec.lastHitAt < KILL_CREDIT_WINDOW;
        const close = (rec.lastDistance ?? 99) < KILL_CREDIT_DISTANCE;
        damageHistory.delete(id);
        if (!recent || !close) return; // 走失/卸载，不算
        const name = rec.name || 'unknown';
        const kills = task.stats.kills;
        const key = name.length <= 120 && ensureMonitorKey(kills, name, initialKills) !== undefined
            ? name : '其他（合并）';
        kills[key] = (kills[key] || 0) + 1;
        task.stats.totalKills++;
        emitLog(`击杀 ${name} [总计: ${task.stats.totalKills}]`);
    };

    const handleEntityDead = (entity) => {
        if (!live(run) || !entity) return;
        if (damageHistory.get(entity.id)?.entity === entity) creditKillIfRecent(entity.id);
        if (task.currentTarget === entity) forgetTarget();
    };

    const handleEntityGone = handleEntityDead;

    // 标记被其他玩家打过的怪 → 不抢
    // E6：把热路径里的「全量遍历 bot.entities 找玩家」降为 150ms 缓存的玩家列表——
    // 每个受伤事件都照常评估（横扫剑同 tick 打多只怪、姊妹事件不丢），但实体表扫描每 150ms 才做一次。
    // 缓存的是实体对象引用，position 由 mineflayer 实时更新，距离判断不吃旧坐标。
    let playerCacheAt = 0;
    let playerCache = [];
    const handleEntityHurt = (entity) => {
        if (!live(run) || !entity?.position || bot.entities[entity.id] !== entity) return;
        if (entity.type === 'player') return;
        const nowHurt = Date.now();
        if (nowHurt - playerCacheAt >= PLAYER_CACHE_TTL) {
            playerCacheAt = nowHurt;
            playerCache = entityList(bot.entities).filter(
                (e) => e.type === 'player' && e.username !== bot.username && e.position,
            );
        }
        for (const e of playerCache) {
            if (e.position) {
                try {
                    if (e.position.distanceTo(entity.position) <= 10) {
                        const prior = damageHistory.get(entity.id);
                        const rec = prior?.entity === entity ? prior : { entity };
                        rec.hurtByPlayerAt = Date.now();
                        damageHistory.set(entity.id, rec);
                        // 当前目标被别人打了 → 让出
                        const cur = botInstance.mobHunterTask.currentTarget;
                        if (cur === entity) forgetTarget();
                        return;
                    }
                } catch (_err) {}
            }
        }
    };

    // ===== 安全检查 + damageHistory GC =====
    const safetyCheck = () => {
        if (!live(run)) return;

        // GC：清理过期 damageHistory
        const now = Date.now();
        const cutoff = now - DAMAGE_HISTORY_TTL;
        if (now >= skipUntil) skippedTarget = null;
        if (now - playerCacheAt >= PLAYER_CACHE_TTL) playerCache.length = 0;
        if (!task.currentTarget) holograms.truncate(0);
        for (const [id, rec] of damageHistory) {
            const t = Math.max(rec.lastHitAt || 0, rec.hurtByPlayerAt || 0);
            if (t < cutoff) damageHistory.delete(id);
        }

        if (!task.safetyEnabled || !bot.entity) return;
        const nearbyPlayers = findNearbyPlayers();

        if (nearbyPlayers.length > 0) {
            if (!task.pausedByPlayer) {
                task.pausedByPlayer = true;
                task.stats.playersDetected++;
                forgetTarget();
                const names = nearbyPlayers.map(p => p.username).join(', ');
                emitLog(`检测到玩家 [${names}]，暂停追怪`);
            }
        } else if (task.pausedByPlayer) {
            task.pausedByPlayer = false;
            const wait = RESUME_COOLDOWN_MIN + Math.random() * RESUME_COOLDOWN_RANGE;
            resumeAfter = Date.now() + wait;
            emitLog(`玩家已离开，${Math.floor(wait / 1000)} 秒后恢复`);
        }
    };

    // 「开了却不打」诊断：连续 10 秒找不到目标就把视野里实际看到的名字播报出来——
    // 用户照着日志就知道关键词该填什么、或目标是不是被黑名单/让位规则滤掉了，不用猜。
    const diagnoseNoTarget = (entities) => {
        const now = Date.now();
        if (!noTargetSince) { noTargetSince = now; return; }
        if (now - noTargetSince < 10000 || now - lastDiagAt < 30000) return;
        lastDiagAt = now;
        const counts = new Map();
        const lookup = holograms.getLookup();
        let players = 0;
        for (const e of entities) {
            if (!e?.position || e === bot.entity) continue;
            let d;
            try { d = bot.entity.position.distanceTo(e.position); } catch (_err) { continue; }
            if (d > 32) continue;
            if (e.type === 'player') { if (e.username !== bot.username) players++; continue; }
            if (isArmorStand(e) || e.type === 'object' || e.type === 'orb' || e.type === 'other') continue;
            let name = getEntityDisplayName(e);
            const holo = lookup(e);
            if (holo && holo !== name) name = `${name}〔名牌:${holo}〕`;
            counts.set(name, (counts.get(name) || 0) + 1);
        }
        const playerNote = players ? `；附近有 ${players} 个玩家（玩家 8 格内的怪会让位）` : '';
        if (counts.size === 0) {
            emitLog(`追怪诊断: 32 格内没有可打的生物${playerNote}`);
            return;
        }
        const list = [...counts.entries()].slice(0, 8)
            .map(([n, c]) => (c > 1 ? `${n}×${c}` : n)).join('、');
        const why = task.mode === 'keyword'
            ? `都不含关键词 [${task.keywords.join(', ')}]——按上面看到的名字改关键词即可`
            : '都被黑名单或让位规则滤掉了';
        emitLog(`追怪诊断: 看到 ${list}，但${why}${playerNote}`);
    };

    // ===== 主循环 =====
    const huntCycle = async () => {
        syncWorld();
        const owner = run;
        if (!ready(owner)) { releaseBack(); return; }
        if (Date.now() < resumeAfter) { idleScan(); return; }
        if (cycleRunning === owner) return;
        cycleRunning = owner;

        try {
            if (!isInHuntArea(bot.entity.position)) {
                if (task.currentTarget) forgetTarget();
                if (task.returnPoint) setReturnGoal(task.returnPoint);
                return;
            }

            let target = task.currentTarget;
            if (target) {
                const entity = bot.entities[target.id];
                if (entity !== target || !isValidTarget(entity) || !isInHuntArea(entity.position)) {
                    target = null;
                    forgetTarget();
                }
            }

            if (!target) {
                target = findBestTarget();
                if (target) {
                    task.currentTarget = target;
                    targetAcquiredAt = Date.now();
                    noTargetSince = 0;
                    emitLog(`锁定目标: ${getEntityDisplayName(target)}`);
                } else idleScan();
            }

            if (target) await attackTarget(owner, target);
        } catch (_err) {
            // 单次循环异常不影响后续
        } finally {
            if (cycleRunning === owner) cycleRunning = null;
        }
    };

    const handleDeath = () => {
        if (!live(run) || task.isDead) return;
        resetRun();
        awaitingSpawn = true;
        task.isDead = true;
        task.stats.deaths++;
        try { task.lastPosition = bot.entity.position.clone(); } catch (_e) {}

        emitLog(`机器人死亡 (第${task.stats.deaths}次)`);

        if (task.maxDeaths > 0 && task.stats.deaths >= task.maxDeaths) {
            emitLog(`达到最大死亡次数(${task.maxDeaths})，自动停止追怪`);
            botInstance.toggleMobHunter(false);
            return;
        }
        if (task.stopOnDeath) {
            emitLog(`死亡后自动停止追怪`);
            botInstance.toggleMobHunter(false);
            return;
        }
        // 死亡数走 emitLog + stats.deaths（mobhunter:stats ack）双路到 UI，不再单发死事件
    };

    // 从实例 timers 数组移除一个已 clear 的句柄，避免反复 toggle 时数组无界堆积失效句柄(MODA-2)
    const dropTimer = (t) => {
        if (!botInstance.timers || t == null) return;
        const i = botInstance.timers.indexOf(t);
        if (i >= 0) botInstance.timers.splice(i, 1);
    };

    function resetRun() {
        run?.cancel();
        run = task.active ? createTaskRun(botInstance, bot) : null;
        if (returnTimer) {
            clearTimeout(returnTimer);
            dropTimer(returnTimer);
            returnTimer = null;
        }
        forgetTarget();
        damageHistory.clear();
        metadataNames = new WeakMap();
        invalidateMovements();
        skippedTarget = null;
        playerCacheAt = 0;
        playerCache = [];
        task.pausedByPlayer = false;
        resumeAfter = 0;
        lastAttackAt = 0;
        noTargetSince = 0;
        lastDiagAt = 0;
    }

    const scheduleReturn = () => {
        const owner = run;
        const handle = returnTimer = setTimeout(() => {
            if (returnTimer !== handle) return;
            returnTimer = null;
            dropTimer(handle);
            awaitingSpawn = false;
            if (ready(owner) && !task.currentTarget) botInstance.returnToHuntArea();
        }, 2000);
        botInstance.timers.push(handle);
    };

    const handleRespawn = () => {
        if (!live(run) || !task.isDead) return;
        task.isDead = false;
        emitLog('机器人已重生');
        if (task.autoReturnOnDeath) scheduleReturn();
        else emitLog('等待手动返回追怪区域...');
    };

    const syncWorld = watchWorld(botInstance, () => {
        if (!task.active) return;
        const returning = awaitingSpawn && returnTimer;
        awaitingSpawn = false;
        fixedTargetId = null;
        resetRun();
        if (task.isDead) handleRespawn();
        else if (returning) scheduleReturn();
    });

    botInstance.returnToHuntArea = () => {
        if (!ready(run)) return;
        const returnPoint = botInstance.mobHunterTask.returnPoint || botInstance.mobHunterTask.lastPosition;
        if (!returnPoint) {
            emitLog(`没有设置返回点，无法返回`);
            return;
        }
        emitLog(`正在返回追怪区域 (${Math.floor(returnPoint.x)}, ${Math.floor(returnPoint.y)}, ${Math.floor(returnPoint.z)})`);

        try {
            setReturnGoal(returnPoint);
        } catch (e) {
            emitLog(`返回失败: ${e.message}`);
        }
    };

    botInstance.getMobHunterStats = () => {
        const stats = botInstance.mobHunterTask.stats;
        if (!stats.startTime) return null;
        const runTime = (Date.now() - stats.startTime) / 1000 / 60;
        const curTarget = botInstance.mobHunterTask.currentTarget
            ? getEntityDisplayName(botInstance.mobHunterTask.currentTarget) : null;
        return {
            // 当前活动：暂停（检测到玩家）> 追击目标 > 搜索——追怪「原地发呆」时用户能看出是哪种情况
            activity: botInstance.mobHunterTask.pausedByPlayer
                ? '检测到玩家，已暂停（安全策略）'
                : curTarget ? `追击 ${curTarget}` : '搜索目标中…',
            mode: botInstance.mobHunterTask.mode,
            keywords: botInstance.mobHunterTask.keywords,
            totalKills: stats.totalKills,
            killsByType: stats.kills,
            deaths: stats.deaths,
            playersDetected: stats.playersDetected,
            runTime: Math.floor(runTime),
            killRate: (stats.totalKills / Math.max(runTime, 1)).toFixed(2),
            currentTarget: curTarget ?? '无',
            currentTargetEntityId: botInstance.mobHunterTask.currentTarget?.id ?? null,
            singleTargetFocus: botInstance.mobHunterTask.singleTargetFocus,
            isPaused: botInstance.mobHunterTask.pausedByPlayer,
            area: botInstance.mobHunterTask.huntArea
                ? (botInstance.mobHunterTask.huntArea.radius
                    ? `半径${botInstance.mobHunterTask.huntArea.radius}`
                    : `(${botInstance.mobHunterTask.huntArea.x1},${botInstance.mobHunterTask.huntArea.y1},${botInstance.mobHunterTask.huntArea.z1})~(${botInstance.mobHunterTask.huntArea.x2},${botInstance.mobHunterTask.huntArea.y2},${botInstance.mobHunterTask.huntArea.z2})`)
                : undefined,
        };
    };

    function stopCycle() {
        task.active = false;
        awaitingSpawn = false;
        fixedTargetId = null;
        resetRun();
        if (task.timer) { clearInterval(task.timer); dropTimer(task.timer); task.timer = null; }
        if (task.safetyCheckTimer) { clearInterval(task.safetyCheckTimer); dropTimer(task.safetyCheckTimer); task.safetyCheckTimer = null; }
        if (hunterListenersAttached) {
            bot.removeListener('death', handleDeath);
            bot.removeListener('respawn', handleRespawn);
            bot.removeListener('entityDead', handleEntityDead);
            bot.removeListener('entityGone', handleEntityGone);
            bot.removeListener('entityHurt', handleEntityHurt);
            hunterListenersAttached = false;
        }
    }

    function restoreCombat() {
        if (task._resumeCombat && botInstance.combatConfig) {
            botInstance.combatConfig.enabled = true;
            emitLog('已恢复杀戮光环');
        }
        task._resumeCombat = false;
    }

    botInstance.toggleMobHunter = (active, config = {}) => {
        config = require('../adapters').getServerAdapter(botInstance.config)?.hunterConfig?.(botInstance, config) || config;
        stopCycle();
        if (config.singleTargetFocus !== undefined) task.singleTargetFocus = config.singleTargetFocus === true;
        if (active && task.singleTargetFocus && Number.isInteger(config.preferredTargetId)
            && config.preferredTargetId >= 0) fixedTargetId = config.preferredTargetId;

        if (config.mode) task.mode = config.mode;
        if (config.keywords !== undefined) {
            task.keywords = Array.isArray(config.keywords)
                ? config.keywords : String(config.keywords).split(',').map(k => k.trim()).filter(k => k);
        }
        if (config.blacklist !== undefined) {
            task.blacklist = Array.isArray(config.blacklist)
                ? config.blacklist : String(config.blacklist).split(',').map(k => k.trim()).filter(k => k);
        }
        // 旧默认黑名单迁移：老默认值全是引擎本就按实体类型过滤的（盔甲架/掉落物/展示框…），
        // 起不到保护友军作用。识别到原封不动的旧默认就整组换成新默认（用户自己改过的不动）。
        {
            const OLD_DEFAULTS = [
                'armor_stand,item,item_frame',
                'armor_stand,experience_orb,item,item_frame,painting',
            ];
            const cur = (task.blacklist || []).map(s => String(s).toLowerCase()).sort().join(',');
            if (OLD_DEFAULTS.includes(cur)) {
                task.blacklist = ['villager', 'iron_golem', 'snow_golem', 'wolf', 'cat', 'parrot', 'allay'];
                if (active) emitLog('黑名单还是旧默认值，已自动更新为保护友军（村民/傀儡/宠物）');
            }
        }
        if (config.huntArea !== undefined) task.huntArea = config.huntArea;
        if (config.returnPoint !== undefined) task.returnPoint = config.returnPoint;
        if (config.safetyEnabled !== undefined) task.safetyEnabled = config.safetyEnabled;
        if (config.playerDetectRadius !== undefined) task.playerDetectRadius = config.playerDetectRadius;
        if (config.attackRange !== undefined) task.attackRange = config.attackRange;
        if (Number.isFinite(config.chaseTimeout) && config.chaseTimeout > 0) task.chaseTimeout = config.chaseTimeout;
        if (config.canDig !== undefined) { task.canDig = config.canDig; invalidateMovements(); }
        if (config.canPlace !== undefined) { task.canPlace = config.canPlace; invalidateMovements(); }
        if (config.autoReturnOnDeath !== undefined) task.autoReturnOnDeath = config.autoReturnOnDeath;
        if (config.stopOnDeath !== undefined) task.stopOnDeath = config.stopOnDeath;
        if (config.maxDeaths !== undefined) task.maxDeaths = config.maxDeaths;

        // 关键词模式 + 空关键词 = 永远无目标。这是「开了却一动不动」最常见的原因，拒绝启动并说清楚。
        if (active && task.mode === 'keyword' && (!task.keywords || task.keywords.length === 0)) {
            restoreCombat();
            return { success: false, error: '关键词模式要先填关键词（怪物头顶显示什么就填什么）；想见怪就打请切到「全部怪物」模式' };
        }

        if (active) {
            task.active = true;
            resetRun();
            task.stats = { kills: {}, totalKills: 0, deaths: 0, startTime: Date.now(), playersDetected: 0 };
            task.isDead = false;

            // 互斥：暂停杀戮光环，避免双攻击循环互相干扰
            if (botInstance.combatConfig?.enabled) {
                botInstance.combatConfig.enabled = false;
                task._resumeCombat = true;
                emitLog(`已暂停杀戮光环（互斥）`);
            }

            // 返回点脚枪提示：没显式设置时取启动时所在位置——在主城开的追怪，死后“回区”就是回主城。
            // 把返回点坐标和来源写进启动日志，用户当场能发现不对。
            const rpAuto = !task.returnPoint && bot.entity;
            if (rpAuto) task.returnPoint = bot.entity.position.clone();
            const rp = task.returnPoint;
            const rpText = rp
                ? `(${Math.floor(rp.x)}, ${Math.floor(rp.y)}, ${Math.floor(rp.z)})${rpAuto ? '（=当前位置，想换请到目标区域重开）' : ''}`
                : '未设置';

            const modeText = task.mode === 'keyword'
                ? `关键词: ${task.keywords.join(', ')}`
                : `全部怪物 (黑名单: ${task.blacklist.length}个)`;

            const areaText = task.huntArea
                ? (task.huntArea.radius
                    ? `半径${task.huntArea.radius}格`
                    : `(${task.huntArea.x1},${task.huntArea.y1},${task.huntArea.z1})~(${task.huntArea.x2},${task.huntArea.y2},${task.huntArea.z2})`)
                : '不限（追到哪打到哪）';
            emitLog(`启动追怪系统\n  模式: ${modeText}\n  安全检测: ${task.safetyEnabled ? '开启' : '关闭'}\n  攻击范围: ${task.attackRange}格\n  区域: ${areaText}\n  返回点: ${rpText}`);

            botInstance.timers = botInstance.timers || [];
            const timer = task.timer = setInterval(() => { if (task.timer === timer) void huntCycle(); }, 350);
            const safetyTimer = task.safetyCheckTimer = setInterval(() => {
                if (task.safetyCheckTimer === safetyTimer) safetyCheck();
            }, 2000);
            botInstance.timers.push(task.timer);
            botInstance.timers.push(task.safetyCheckTimer);

            if (!hunterListenersAttached) {
                bot.on('death', handleDeath);
                bot.on('respawn', handleRespawn);
                bot.on('entityDead', handleEntityDead);
                bot.on('entityGone', handleEntityGone);
                bot.on('entityHurt', handleEntityHurt);
                hunterListenersAttached = true;
            }
        } else {
            restoreCombat();

            const stats = botInstance.getMobHunterStats();
            if (stats) {
                let detail = '';
                for (const [mob, count] of Object.entries(stats.killsByType)) {
                    detail += `    ${mob}: ${count}个\n`;
                }
                emitLog(`追怪统计\n  运行: ${stats.runTime}分钟\n  总击杀: ${stats.totalKills}个\n${detail}  死亡: ${stats.deaths}次\n  效率: ${stats.killRate}个/分钟\n  玩家检测: ${stats.playersDetected}次`);
            }
            emitLog(`追怪系统已关闭`);
        }
        return { success: true };
    };

    botInstance.setHuntAreaCircle = (radius) => {
        if (!bot.entity) return { success: false, error: '机器人未在线' };
        const center = bot.entity.position.clone();
        botInstance.mobHunterTask.huntArea = { center: { x: center.x, y: center.y, z: center.z }, radius };
        emitLog(`设置圆形追怪区域\n  中心: (${Math.floor(center.x)}, ${Math.floor(center.y)}, ${Math.floor(center.z)})\n  半径: ${radius}格`);
        return { success: true };
    };

    botInstance.setHuntAreaBox = (x1, y1, z1, x2, y2, z2) => {
        botInstance.mobHunterTask.huntArea = {
            x1: Math.min(x1, x2), x2: Math.max(x1, x2),
            y1: Math.min(y1, y2), y2: Math.max(y1, y2),
            z1: Math.min(z1, z2), z2: Math.max(z1, z2)
        };
        emitLog(`设置矩形追怪区域\n  范围: (${x1},${y1},${z1}) 到 (${x2},${y2},${z2})`);
        return { success: true };
    };

    // ===== 区域选取（sel1/sel2 矩形选区，类 Baritone） =====
    botInstance._huntSel1 = null;

    botInstance.setHuntSel1 = () => {
        if (!bot.entity) return { success: false, error: '机器人未在线' };
        const p = bot.entity.position;
        botInstance._huntSel1 = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
        emitLog(`追怪区域角1: (${botInstance._huntSel1.x}, ${botInstance._huntSel1.y}, ${botInstance._huntSel1.z})`);
        return { success: true, pos: botInstance._huntSel1, needSel2: true };
    };

    botInstance.setHuntSel2 = () => {
        if (!bot.entity) return { success: false, error: '机器人未在线' };
        if (!botInstance._huntSel1) return { success: false, error: '请先标记角1' };
        const p = bot.entity.position;
        const s1 = botInstance._huntSel1;
        const s2 = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
        botInstance.mobHunterTask.huntArea = {
            x1: Math.min(s1.x, s2.x), y1: Math.min(s1.y, s2.y), z1: Math.min(s1.z, s2.z),
            x2: Math.max(s1.x, s2.x), y2: Math.max(s1.y, s2.y), z2: Math.max(s1.z, s2.z),
        };
        botInstance._huntSel1 = null;
        const a = botInstance.mobHunterTask.huntArea;
        emitLog(`追怪区域已设定: (${a.x1},${a.y1},${a.z1}) ~ (${a.x2},${a.y2},${a.z2})`);
        return { success: true, area: a };
    };

    botInstance.clearHuntArea = () => {
        botInstance.mobHunterTask.huntArea = null;
        botInstance._huntSel1 = null;
        emitLog('已清除追怪区域限制');
        return { success: true };
    };

    botInstance.cleanupHooks = botInstance.cleanupHooks || [];
    botInstance.cleanupHooks.push(() => {
        stopCycle();
        task._resumeCombat = false;
    });
};
