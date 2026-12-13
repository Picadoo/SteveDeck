const { createTaskRun, watchWorld } = require('../utils/taskRun');
const { entityList } = require('../utils/entityList');

function selectTargets(bot, cfg, valid) {
    const candidates = [];
    const pos = bot.entity.position;
    let cutoff = cfg.range ** 2;
    const limit = cfg.maxTargets;
    const bounded = Number.isInteger(limit) && limit >= 1 && limit <= 10;
    let full = false;
    for (const target of entityList(bot.entities)) {
        const point = target?.position;
        if (!point) continue;
        const distance = (pos.x - point.x) ** 2 + (pos.y - point.y) ** 2 + (pos.z - point.z) ** 2;
        if (!(distance <= cutoff) || (full && distance === cutoff)) continue;
        if (!valid(target)) continue;
        if (!bounded) {
            candidates.push({ target, distance });
            continue;
        }
        let index = full ? limit - 1 : candidates.length;
        const entry = full ? candidates[index] : {};
        while (index > 0 && distance < candidates[index - 1].distance) {
            candidates[index] = candidates[index - 1];
            index--;
        }
        entry.target = target;
        entry.distance = distance;
        candidates[index] = entry;
        full = candidates.length === limit;
        if (full) cutoff = candidates[limit - 1].distance;
    }
    if (!candidates.length) return;
    return bounded ? candidates
        : candidates.sort((first, second) => first.distance - second.distance).slice(0, limit);
}

module.exports = (botInstance) => {
    const bot = botInstance.bot;
    const { entityDisplayName, isArmorStand } = require('../utils/entityName');
    const healthOf = e => e.health ?? (bot.version === '1.12.2' ? e.metadata?.[7] ?? e.metadata?.[6] : undefined);
    const combatPolicy = () => require('../adapters').getServerAdapter(botInstance.config)?.combatPolicy?.(botInstance);
    
    // 确保默认配置完整
    botInstance.combatConfig = { 
        enabled: false, 
        range: 4.5, 
        maxTargets: 2, 
        antiKb: true,
        attackPlayers: false,
        attackMobs: true,
        ...botInstance.combatConfig 
    };

    // 运行统计：模块页展示「在干什么」——开着却看不到效果是用户明确反馈过的痛点
    const stats = { attacks: 0, lastTarget: null, lastAttackAt: 0, startedAt: Date.now(), lastBatch: [] };
    botInstance.getCombatStats = () => {
        const cfg = botInstance.combatConfig;
        const recent = stats.lastAttackAt > 0 && Date.now() - stats.lastAttackAt < 3000;
        const policy = combatPolicy();
        return {
            activity: policy && !policy.ready() ? policy.waitingActivity : recent
                ? `攻击 ${stats.lastTarget || '目标'}`
                : `警戒中（${cfg.range} 格内无${cfg.attackPlayers && cfg.attackMobs ? '目标' : cfg.attackPlayers ? '玩家' : '怪物'}）`,
            attacks: stats.attacks,
            lastTarget: stats.lastTarget || '—',
            targetsPerCycle: recent ? stats.lastBatch.length : 0,
            lastTargets: [...stats.lastBatch.reduce((m,t)=>m.set(t.name,(m.get(t.name)||0)+1),new Map())].map(([name,count])=>`${name} ×${count}`).join('、') || '—',
            targetEntityIds: stats.lastBatch.map(t=>t.id),
        };
    };

    let run;
    let attacking;
    let attackInterval = null;
    let disposed = false;

    function resetRun() {
        run?.cancel();
        run = !disposed && botInstance.combatConfig.enabled ? createTaskRun(botInstance, bot) : null;
        stats.lastBatch = [];
        stats.lastAttackAt = 0;
    }
    const syncWorld = watchWorld(botInstance, resetRun);

    const runAttackTick = async () => {
        syncWorld();
        const owner = run;
        if (!owner?.current() || attacking === owner || !bot.entity?.position) return;
        attacking = owner;
        try {
            const cfg = botInstance.combatConfig;
            const policy = combatPolicy();
            const ready = () => owner.current() && cfg.enabled && bot.entity?.position && !botInstance.mobHunterTask?.active
                && !botInstance.isBodyBusy?.() && (!policy || policy.ready());
            if (!ready()) return;
            const valid = target => {
                if (!target?.position || target === bot.entity || target.isValid === false || isArmorStand(target)
                    || bot.entities?.[target.id] !== target || healthOf(target) <= 0 || (policy && !policy.accepts(target))) return false;
                if (target.type === 'player') return cfg.attackPlayers;
                return cfg.attackMobs && ['mob', 'hostile', 'animal'].includes(target.type);
            };
            const selected = selectTargets(bot, cfg, valid);
            if (!selected) return;
            const batch = [];
            for (const { target } of selected) {
                if (!ready()) break;
                if (!valid(target)) continue;
                try {
                    await owner.wait(() => bot.lookAt(target.position.offset(0, (target.height || 1.8) / 2, 0), true), 3000, '转向');
                    if (!ready() || !valid(target) || !(bot.entity.position.distanceTo(target.position) <= cfg.range)) continue;
                    await owner.wait(() => bot.attack(target), 3000, '攻击');
                    if (!owner.current()) return;
                    stats.attacks++;
                    stats.lastTarget = entityDisplayName(target, String(target.id));
                    stats.lastAttackAt = Date.now();
                    batch.push({ id: target.id, name: stats.lastTarget });
                } catch (error) {
                    if (!owner.current() || error.code === 'TASK_TIMEOUT') break;
                }
            }
            if (owner.current()) stats.lastBatch = batch;
        } catch (error) {
            if (owner.current()) botInstance.uiLog?.(`战斗出错: ${error.message}`);
        } finally {
            if (attacking === owner) attacking = null;
        }
    };

    // 按需启停 400ms 攻击定时器：关闭战斗时零空转唤醒（多 bot 挂机时省去全部闲置 interval）
    const syncAttackTimer = () => {
        const want = !disposed && !!botInstance.combatConfig?.enabled;
        if (want && !attackInterval) {
            const timer = attackInterval = setInterval(() => {
                if (attackInterval === timer) void runAttackTick();
            }, 400);
            botInstance.timers = botInstance.timers || [];
            botInstance.timers.push(attackInterval);
        } else if (!want && attackInterval) {
            clearInterval(attackInterval);
            if (Array.isArray(botInstance.timers)) {
                const i = botInstance.timers.indexOf(attackInterval);
                if (i >= 0) botInstance.timers.splice(i, 1);
            }
            attackInterval = null;
        }
    };

    // 监听 combatConfig.enabled 赋值与整个 combatConfig 替换（兼容所有现有调用点：moduleHandlers/restore/mob_hunter/stopAllActions）
    const wrapCombatConfig = (raw) => {
        const cfg = {
            enabled: false,
            range: 4.5,
            maxTargets: 2,
            antiKb: true,
            attackPlayers: false,
            attackMobs: true,
            ...(raw || {}),
        };
        let enabledVal = !!cfg.enabled;
        Object.defineProperty(cfg, 'enabled', {
            configurable: true,
            enumerable: true,
            get() { return enabledVal; },
            set(v) {
                if (cfg !== wrappedCombatConfig) { enabledVal = !!v; return; }
                if (botInstance.mobHunterTask?.active) botInstance.mobHunterTask._resumeCombat = false;
                if (enabledVal === !!v) return;
                enabledVal = !!v;
                resetRun();
                syncAttackTimer();
            },
        });
        return cfg;
    };

    let wrappedCombatConfig = wrapCombatConfig(botInstance.combatConfig);
    Object.defineProperty(botInstance, 'combatConfig', {
        configurable: true,
        enumerable: true,
        get() { return wrappedCombatConfig; },
        set(next) {
            wrappedCombatConfig = wrapCombatConfig(next);
            if (botInstance.mobHunterTask?.active) botInstance.mobHunterTask._resumeCombat = false;
            resetRun();
            syncAttackTimer();
        },
    });
    resetRun();
    syncAttackTimer();

    // 防击退：mineflayer 4.x 不再发 'velocity' 事件（旧实现是死代码，从不触发）。
    // 正确做法：直接拦截服务器对「机器人自身实体」下发的 entity_velocity 包，开启时清掉水平击退
    // （保留竖直分量，避免影响跳跃/坠落）。本监听器注册晚于 mineflayer 内置处理，能在其更新速度后清零。
    const onEntityVelocity = (packet) => {
        try {
            if (!botInstance.combatConfig.antiKb || !bot.entity) return;
            if (packet.entityId !== bot.entity.id) return;
            bot.entity.velocity.x = 0;
            bot.entity.velocity.z = 0;
        } catch (_err) {
            // 忽略
        }
    };
    if (bot._client) bot._client.on('entity_velocity', onEntityVelocity);

    // 清理钩子
    botInstance.cleanupHooks = botInstance.cleanupHooks || [];
    botInstance.cleanupHooks.push(() => {
        disposed = true;
        run?.cancel();
        syncAttackTimer();
        if (bot._client) bot._client.removeListener('entity_velocity', onEntityVelocity);
        if (botInstance.combatConfig !== wrappedCombatConfig) return;
        // 还原为普通对象，避免跨重连保留旧闭包引用
        const snapshot = { ...wrappedCombatConfig };
        Object.defineProperty(botInstance, 'combatConfig', {
            configurable: true,
            enumerable: true,
            writable: true,
            value: snapshot,
        });
    });
};
