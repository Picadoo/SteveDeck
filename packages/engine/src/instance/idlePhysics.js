// 静止物理休眠（Route A 核心 CPU 优化）：
// Mineflayer 的 physics.js 默认对每只在线 bot 以 20Hz 运行完整 3D 碰撞仿真（new PlayerState + 多次 blockAt），
// 即便 bot 完全静止站桩（挂机/钓鱼/待命/假人）也持续烧 CPU 与 GC。
//
// 安全设计原则（确保机器人的任何操作 100% 正常，零回归）：
//  1) 仅当「在地面 + 无速度 + 不在液体/蛛网 + 未骑乘/滑翔 + 全按键松开 + 无移动类模块/寻路目标/外部 physicsTick 监听
//     + 坐标连续静止 ≥ 3s」时才将 bot.physicsEnabled 置为 false。
//  2) bot.physicsEnabled = false 时，Mineflayer 的 updatePosition() 依然照常发送 1s 位置心跳包、
//     平滑处理 bot.look()/bot.lookAt()，仅跳过最耗 CPU 的 physics.simulatePlayer()。
//  3) 任意唤醒条件（按键/寻路/击退/爆炸/传送/复活/脚下或周边方块变动/waitForTicks/新 physicsTick 监听）
//     均以 0ms 同步唤醒（prependListener 抢在 physics.js 之前恢复 physicsEnabled = true）。
//  4) 不干扰 rawMove（模组服直发坐标包移动）：rawMove 启动前先唤醒并接管 physicsEnabled。

const { maintenance } = require('./maintenance');
const SETTLE_MS = 3000;
const CHECK_INTERVAL_MS = 1000;
const CONTROL_KEYS = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];

function hasActiveControl(bot) {
    if (!bot?.controlState) return false;
    for (const k of CONTROL_KEYS) {
        if (bot.controlState[k]) return true;
    }
    return false;
}

function isVelocityResting(v) {
    if (!v) return true;
    return (
        Math.abs(v.x || 0) < 0.005 &&
        Math.abs(v.z || 0) < 0.005 &&
        (v.y || 0) <= 0.005 &&
        (v.y || 0) >= -0.1
    );
}

function isNearbyBlockChange(botPos, loc) {
    if (!botPos || !loc) return false;
    const bx = Math.floor(botPos.x);
    const by = Math.floor(botPos.y);
    const bz = Math.floor(botPos.z);
    return (
        Math.abs(loc.x - bx) <= 1 &&
        Math.abs(loc.z - bz) <= 1 &&
        loc.y >= by - 2 &&
        loc.y <= by + 2
    );
}

function isNearbyChunk(botPos, chunkX, chunkZ) {
    if (!botPos || !Number.isFinite(chunkX) || !Number.isFinite(chunkZ)) return false;
    const cx = Math.floor(botPos.x / 16);
    const cz = Math.floor(botPos.z / 16);
    return Math.abs(chunkX - cx) <= 1 && Math.abs(chunkZ - cz) <= 1;
}

/**
 * 判断 bot 当前是否满足「可安全进入物理休眠」的瞬时条件（不含静止时长判定）。
 * 纯逻辑抽离便于单测覆盖全部防误睡条件。
 */
function canSleepPhysicsNow(inst) {
    const bot = inst?.bot;
    if (!bot?.entity?.position) return false;
    if (inst._rawTimer) return false; // rawMove 独占物理开关
    const pos = bot.entity.position;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return false;

    // 必须在实心地面且不在水/岩浆/蛛网/载具/滑翔/挖掘/持续使用物品状态
    if (!bot.entity.onGround) return false;
    if (bot.entity.isInWater || bot.entity.isInLava || bot.entity.isInWeb) return false;
    if (bot.vehicle || bot.entity.elytraFlying) return false;
    if (bot.targetDigBlock || bot.usingHeldItem) return false;
    if (!isVelocityResting(bot.entity.velocity)) return false;
    if (inst._manualControlActive || hasActiveControl(bot)) return false;

    // 任意依赖连续移动/寻路的活跃模块运行期间不休眠
    if (
        inst.autoMineTask?.active ||
        inst.farmTask?.active ||
        inst.mobHunterTask?.active ||
        inst.followTask?.active ||
        inst._customJs
    ) {
        return false;
    }

    // 寻路存在活动目标时不休眠（注意：绝不触发 pathfinder 懒加载 getter）
    if (inst._lightWalkActive) return false;
    if (inst._pathfinderLoaded && bot.pathfinder?.goal) return false;

    // 存在外部 physicsTick / physicTick 监听者（如 bot.waitForTicks、自定义脚本）时不休眠；
    // pathfinder 加载后本身会挂监控监听，优先使用加载前后实测增量，缺省按 1 兜底。
    if (typeof bot.listenerCount === 'function') {
        const pfListeners = Number.isInteger(inst._pathfinderPhysicsListeners)
            ? inst._pathfinderPhysicsListeners
            : 1;
        const allowedPhysicsListeners = inst._pathfinderLoaded ? pfListeners : 0;
        if (bot.listenerCount('physicsTick') > allowedPhysicsListeners) return false;
        if (bot.listenerCount('physicTick') > 0) return false;
    }

    return true;
}

function attachIdlePhysics(inst) {
    const bot = inst?.bot;
    if (!bot) return () => {};

    let sleeping = false;
    let stillSince = 0;
    let lastX = NaN;
    let lastY = NaN;
    let lastZ = NaN;

    const wake = () => {
        stillSince = 0;
        lastX = NaN;
        if (sleeping) {
            sleeping = false;
            inst._physicsSleeping = false;
            // rawMove 运行期间由 rawMove 接管 physicsEnabled，不抢回
            if (!inst._rawTimer) {
                try { bot.physicsEnabled = true; } catch (_e) { /* ignore */ }
            }
        }
        if (inst._manualControlActive && (inst._chunkRetentionShrunk || inst._chunkIdleSince)) {
            inst.restoreChunkRetention?.();
        }
    };
    inst.wakePhysics = wake;
    inst._physicsSleeping = false;

    // 1. 包装 setControlState / elytraFly：任一控制键按下或起飞瞬间 0ms 唤醒
    const origSetControlState = typeof bot.setControlState === 'function' ? bot.setControlState : null;
    function wrappedSetControlState(control, state) {
        if (state) wake();
        return origSetControlState.call(this, control, state);
    }
    if (origSetControlState) bot.setControlState = wrappedSetControlState;
    const onRespawn = () => {
        if (inst.bot !== bot) return;
        if (inst._manualControlActive) {
            inst._manualControlStates?.clear();
            inst._manualControlActive = false;
            bot.jumpQueued = false;
            try { bot.clearControlStates?.(); } catch {}
        }
        if (inst._rawTimer) inst.stopRawMove?.();
        wake();
    };
    bot.on('respawn', onRespawn);
    const detachControl = () => {
        bot.removeListener('respawn', onRespawn);
        if (bot.setControlState === wrappedSetControlState) bot.setControlState = origSetControlState;
        if (inst.wakePhysics === wake) delete inst.wakePhysics;
    };
    if (process.env.MCBOT_DISABLE_IDLE_PHYSICS === '1') {
        inst.cleanupHooks = inst.cleanupHooks || [];
        inst.cleanupHooks.push(detachControl);
        return detachControl;
    }
    const origElytraFly = typeof bot.elytraFly === 'function' ? bot.elytraFly : null;
    if (origElytraFly) {
        bot.elytraFly = function wrappedElytraFly(...args) {
            wake();
            return origElytraFly.apply(this, args);
        };
    }

    // 2. 新注册 physicsTick / physicTick 监听（如 bot.waitForTicks / pathfinder / custom_js）瞬间唤醒
    const onNewListener = (ev) => {
        if (ev === 'physicsTick' || ev === 'physicTick') wake();
    };
    bot.on('newListener', onNewListener);

    // 3. 生命周期/外部力事件唤醒
    const onWakeEvent = () => wake();
    bot.on('mount', onWakeEvent);
    bot.on('dismount', onWakeEvent);
    bot.on('forcedMove', onWakeEvent);

    const client = bot._client;
    const onVelocity = (packet) => {
        if (bot.entity && packet && packet.entityId === bot.entity.id) wake();
    };
    const onExplosion = () => wake();
    const onPosition = () => wake();
    const onBlockChange = (packet) => {
        if (sleeping && isNearbyBlockChange(bot.entity?.position, packet?.location)) wake();
    };
    const onMultiBlockChange = (packet) => {
        if (!sleeping) return;
        const cx = packet?.chunkCoordinates?.x ?? packet?.chunkX;
        const cz = packet?.chunkCoordinates?.z ?? packet?.chunkZ;
        if (cx === undefined || cz === undefined || isNearbyChunk(bot.entity?.position, cx, cz)) {
            wake();
        }
    };

    if (client) {
        // prependListener 保证在 physics.js 处理击退/爆炸/传送包之前 physicsEnabled 已恢复为 true
        if (typeof client.prependListener === 'function') {
            client.prependListener('entity_velocity', onVelocity);
            client.prependListener('explosion', onExplosion);
            client.prependListener('position', onPosition);
        } else {
            client.on('entity_velocity', onVelocity);
            client.on('explosion', onExplosion);
            client.on('position', onPosition);
        }
        client.on('block_change', onBlockChange);
        client.on('multi_block_change', onMultiBlockChange);
    }

    // 4. 每秒评估一次是否已稳定静止 ≥ 3s；已休眠期间复核是否出现不允许休眠的新状态
    const evaluate = () => {
        if (!bot.entity?.position) return;
        if (!canSleepPhysicsNow(inst)) {
            if (sleeping) wake();
            else stillSince = 0;
            return;
        }
        const p = bot.entity.position;
        const now = Date.now();
        if (
            Number.isFinite(lastX) &&
            Math.abs(p.x - lastX) < 0.001 &&
            Math.abs(p.y - lastY) < 0.001 &&
            Math.abs(p.z - lastZ) < 0.001
        ) {
            if (!sleeping && stillSince > 0 && now - stillSince >= SETTLE_MS) {
                sleeping = true;
                inst._physicsSleeping = true;
                try { bot.physicsEnabled = false; } catch (_e) { /* ignore */ }
            }
        } else {
            lastX = p.x;
            lastY = p.y;
            lastZ = p.z;
            stillSince = now;
            if (sleeping) wake();
        }
    };
    inst._evaluateIdlePhysics = evaluate; // 供单测直接驱动

    const stopChecking = maintenance.every(inst, 'idlePhysics', CHECK_INTERVAL_MS, evaluate);

    const detach = () => {
        stopChecking();
        detachControl();
        if (origElytraFly && bot.elytraFly !== origElytraFly) {
            bot.elytraFly = origElytraFly;
        }
        bot.removeListener('newListener', onNewListener);
        bot.removeListener('mount', onWakeEvent);
        bot.removeListener('dismount', onWakeEvent);
        bot.removeListener('forcedMove', onWakeEvent);
        if (client) {
            client.removeListener('entity_velocity', onVelocity);
            client.removeListener('explosion', onExplosion);
            client.removeListener('position', onPosition);
            client.removeListener('block_change', onBlockChange);
            client.removeListener('multi_block_change', onMultiBlockChange);
        }
        inst._physicsSleeping = false;
        delete inst._evaluateIdlePhysics;
    };

    inst.cleanupHooks = inst.cleanupHooks || [];
    inst.cleanupHooks.push(detach);
    return detach;
}

module.exports = {
    SETTLE_MS,
    canSleepPhysicsNow,
    isNearbyBlockChange,
    attachIdlePhysics,
};
