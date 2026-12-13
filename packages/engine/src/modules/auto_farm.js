const Vec3 = require('vec3');
const gotoWithTimeout = require('../utils/gotoWithTimeout');
const { createTaskRun, watchWorld, confirmationDelay, digBlock } = require('../utils/taskRun');
const { findBlocks } = require('../utils/blockSearch');

module.exports = (botInstance) => {
    const bot = botInstance.bot;
    const { goals } = require('mineflayer-pathfinder');

    const CROP_DATABASE = {
        wheat: { name: '小麦', matureAge: 7, seedName: 'wheat_seeds', dropName: 'wheat', canUseBoneMeal: true },
        carrots: { name: '胡萝卜', matureAge: 7, seedName: 'carrot', dropName: 'carrot', canUseBoneMeal: true },
        potatoes: { name: '土豆', matureAge: 7, seedName: 'potato', dropName: 'potato', canUseBoneMeal: true },
        beetroots: { name: '甜菜根', matureAge: 3, seedName: 'beetroot_seeds', dropName: 'beetroot', canUseBoneMeal: true },
        pumpkin: { name: '南瓜', matureAge: -1, seedName: 'pumpkin_seeds', dropName: 'pumpkin', canUseBoneMeal: false, isStemCrop: true },
        melon: { name: '西瓜', matureAge: -1, seedName: 'melon_seeds', dropName: 'melon', canUseBoneMeal: false, isStemCrop: true }
    };

    const task = botInstance.farmTask = {
        active: false,
        cropTypes: ['wheat'],
        scanRadius: 32,
        useBoneMeal: false,
        autoReplant: true,
        sortInventory: false, // 默认关闭，堆叠逻辑不可靠
        timer: null,
        _isRunning: false, // 防止循环重入
        stats: { harvested: {}, planted: {}, boneMealUsed: 0, startTime: null, lastHarvest: null }
    };

    const emitLog = (msg) => botInstance.uiLog(msg);
    let run;
    const ready = owner => owner.current() && task.active && botInstance.farmTask === task
        && bot.entity?.position && !botInstance.isBodyBusy?.();
    const reachable = position => {
        const feet = bot.entity.position;
        return Math.hypot(position.x + 0.5 - feet.x, position.y + 0.5 - feet.y - (bot.entity.eyeHeight ?? 1.62),
            position.z + 0.5 - feet.z) <= 4.5;
    };
    const keyOf = pos => `${pos.x},${pos.y},${pos.z}`;
    const vacant = block => block && (block.type === 0 || ['air', 'cave_air', 'void_air'].includes(block.name));

    // 读取作物生长阶段（兼容 getProperties 返回字符串/缺失 → 回退 metadata）
    const cropAge = (block) => {
        let age;
        try {
            const props = block.getProperties ? block.getProperties() : null;
            age = props && props.age !== undefined ? props.age : block.metadata;
        } catch (_err) {
            age = block.metadata;
        }
        return Number(age); // 字符串 "7" → 7；缺失 → NaN
    };

    const isMatureCrop = (block, cropType) => {
        const cropInfo = CROP_DATABASE[cropType];
        if (!cropInfo) return false;
        if (cropInfo.isStemCrop) return block.name === cropInfo.dropName;
        if (block.name !== cropType) return false;
        // 用 >= 而非 ===：避免「getProperties 返回字符串/undefined → 严格相等恒 false → 整片静默不收割」(MODA-7)
        const age = cropAge(block);
        return Number.isFinite(age) && age >= cropInfo.matureAge;
    };

    // 按作物类型列表预解析数字方块 ID 数组，走 mineflayer findBlocks 调色板快路径（比函数谓词快 ~50–100 倍）
    const resolveCropBlockIds = (types) => {
        try {
            const mc = botInstance.getMcData?.();
            if (!mc?.blocksByName) return null;
            const ids = [];
            const idToCrop = new Map();
            for (const cropType of types) {
                const info = CROP_DATABASE[cropType];
                if (!info) continue;
                const blockName = info.isStemCrop ? info.dropName : cropType;
                const b = mc.blocksByName[blockName];
                if (b && Number.isInteger(b.id)) {
                    ids.push(b.id);
                    idToCrop.set(b.id, cropType);
                }
            }
            return ids.length > 0 ? { ids, idToCrop } : null;
        } catch (_e) {
            return null;
        }
    };

    // 合并扫描：优先按数字方块 ID 调色板快路径初筛，再校验生长阶段（避免半径 32 格全量实例化 Block）
    const findAllMatureCrops = () => {
        const types = botInstance.farmTask.cropTypes;
        const allCrops = [];
        const fast = resolveCropBlockIds(types);

        if (fast) {
            // 先拿足够多的同类型作物坐标（含未成熟），再过滤出已成熟的最多 64 棵
            const candidates = findBlocks(bot, {
                matching: fast.ids,
                maxDistance: botInstance.farmTask.scanRadius,
                count: 256,
            });
            for (const pos of candidates) {
                if (allCrops.length >= 64) break;
                const block = bot.blockAt(pos);
                if (!block) continue;
                const cropType = fast.idToCrop.get(block.type);
                if (cropType && isMatureCrop(block, cropType)) {
                    allCrops.push({ position: pos, cropType });
                }
            }
            return allCrops;
        }

        const positions = bot.findBlocks({
            matching: (block) => {
                for (const cropType of types) {
                    if (isMatureCrop(block, cropType)) return true;
                }
                return false;
            },
            maxDistance: botInstance.farmTask.scanRadius,
            count: 64
        });

        positions.forEach(pos => {
            const block = bot.blockAt(pos);
            if (!block) return;
            for (const cropType of types) {
                if (isMatureCrop(block, cropType)) {
                    allCrops.push({ position: pos, cropType });
                    break;
                }
            }
        });

        return allCrops;
    };

    const harvestCrop = async (owner, position, cropType) => {
        try {
            const block = bot.blockAt(position);
            if (!block || !isMatureCrop(block, cropType)) return false;

            // 带清晰超时清理：某棵不可达时不挂死整轮也不泄漏 10s 定时器
            if (!reachable(position)) {
                const goal = new goals.GoalNear(position.x, position.y, position.z, 3);
                await gotoWithTimeout(bot, goal, 10000, { botInstance, taskRun: owner, noDig: true });
            }
            if (!ready(owner) || !reachable(position)) return false;

            // 到达后重新获取方块（可能已被其他玩家收割，或没走到）
            const currentBlock = bot.blockAt(position);
            if (!currentBlock || !isMatureCrop(currentBlock, cropType) || bot.canDigBlock?.(currentBlock) === false) return false;

            await digBlock(owner, bot, currentBlock, true);
            await owner.sleep(confirmationDelay(bot));
            if (!ready(owner) || !vacant(bot.blockAt(position))) return false;

            if (!botInstance.farmTask.stats.harvested[cropType]) {
                botInstance.farmTask.stats.harvested[cropType] = 0;
            }
            botInstance.farmTask.stats.harvested[cropType]++;
            botInstance.farmTask.stats.lastHarvest = new Date();

            const total = Object.values(botInstance.farmTask.stats.harvested).reduce((a, b) => a + b, 0);
            emitLog(`收割 ${CROP_DATABASE[cropType].name} (${position.x}, ${position.y}, ${position.z}) [总计: ${total}]`);
            return true;
        } catch (_err) {
            if (_err.code === 'TASK_CANCELLED' || _err.code === 'TASK_TIMEOUT') throw _err;
            // 寻路失败或挖掘失败，跳过这个作物
            return false;
        }
    };

    const replantCrop = async (owner, position, cropType) => {
        if (!task.autoReplant || !ready(owner) || !reachable(position) || !vacant(bot.blockAt(position))) return false;
        try {
            const cropInfo = CROP_DATABASE[cropType];
            if (cropInfo.isStemCrop) return false; // 南瓜西瓜不需要补种

            // 查找种子
            let seedItem = bot.inventory.items().find(item => item.name === cropInfo.seedName);

            // 胡萝卜/土豆可以用作物本身种
            if (!seedItem && (cropType === 'carrots' || cropType === 'potatoes')) {
                seedItem = bot.inventory.items().find(item => item.name === cropInfo.dropName);
            }
            if (!seedItem) return false;

            await owner.wait(() => bot.equip(seedItem, 'hand'), 8000, '切换种子');
            await owner.sleep(150);
            if (!ready(owner) || !reachable(position) || !vacant(bot.blockAt(position))) return false;
            if ('heldItem' in bot && bot.heldItem?.name !== seedItem.name) return false;

            const farmlandBlock = bot.blockAt(position.offset(0, -1, 0));
            if (!farmlandBlock?.name.includes('farmland')) return false;

            await owner.wait(() => bot.placeBlock(farmlandBlock, new Vec3(0, 1, 0)), 6500, '补种');
            if (!ready(owner) || bot.blockAt(position)?.name !== cropType) return false;

            if (!botInstance.farmTask.stats.planted[cropType]) {
                botInstance.farmTask.stats.planted[cropType] = 0;
            }
            botInstance.farmTask.stats.planted[cropType]++;
            return true;
        } catch (_err) {
            return false;
        }
    };

    const useBoneMeal = async (owner, position, cropType) => {
        if (!botInstance.farmTask.useBoneMeal) return false;
        const cropInfo = CROP_DATABASE[cropType];
        if (!cropInfo?.canUseBoneMeal) return false;
        try {
            const boneMeal = bot.inventory.items().find(item =>
                item.name === 'bone_meal' || item.name === 'dye' && item.metadata === 15 // 1.12.2 兼容
            );
            if (!boneMeal || !reachable(position)) return false;
            await owner.wait(() => bot.equip(boneMeal, 'hand'), 8000, '切换骨粉');
            if (!ready(owner) || !reachable(position)) return false;
            if ('heldItem' in bot && bot.heldItem?.name !== boneMeal.name) return false;
            const block = bot.blockAt(position);
            if (block?.name !== cropType || !(cropAge(block) < cropInfo.matureAge)) return false;
            await owner.wait(() => bot.activateBlock(block), 5000, '使用骨粉');
            if (!ready(owner)) return false;
            botInstance.farmTask.stats.boneMealUsed++;
            return true;
        } catch (_err) {
            return false;
        }
    };

    const boneMealImmatureCrops = async (owner, cropType) => {
        if (!botInstance.farmTask.useBoneMeal) return;
        const cropInfo = CROP_DATABASE[cropType];
        if (!cropInfo?.canUseBoneMeal) return;

        let immatureCrops = [];
        const fast = resolveCropBlockIds([cropType]);
        if (fast) {
            const candidates = findBlocks(bot, {
                matching: fast.ids,
                maxDistance: botInstance.farmTask.scanRadius,
                count: 64,
            });
            for (const pos of candidates) {
                if (immatureCrops.length >= 10) break;
                const block = bot.blockAt(pos);
                if (!block) continue;
                const age = cropAge(block);
                if (Number.isFinite(age) && age < cropInfo.matureAge) immatureCrops.push(pos);
            }
        } else {
            immatureCrops = bot.findBlocks({
                matching: (block) => {
                    if (block.name !== cropType) return false;
                    const age = cropAge(block);
                    return Number.isFinite(age) && age < cropInfo.matureAge;
                },
                maxDistance: botInstance.farmTask.scanRadius,
                count: 10
            });
        }

        const seen = new Set();
        for (const pos of immatureCrops) {
            if (!ready(owner)) break;
            if (seen.has(keyOf(pos))) continue;
            seen.add(keyOf(pos));
            await useBoneMeal(owner, pos, cropType);
            await owner.sleep(300);
        }
    };

    const farmCycle = async (owner) => {
        if (!ready(owner) || task._isRunning) return;
        task._isRunning = true;

        try {
            const allMatureCrops = findAllMatureCrops();

            if (allMatureCrops.length > 0) {
                const cropCounts = {};
                allMatureCrops.forEach(crop => {
                    cropCounts[crop.cropType] = (cropCounts[crop.cropType] || 0) + 1;
                });
                const cropList = Object.entries(cropCounts)
                    .map(([type, count]) => `${CROP_DATABASE[type].name}×${count}`)
                    .join(', ');
                emitLog(`发现 ${allMatureCrops.length} 个成熟作物: ${cropList}`);

                const seen = new Set();
                for (const crop of allMatureCrops) {
                    if (!ready(owner)) break;
                    if (seen.has(keyOf(crop.position))) continue;
                    seen.add(keyOf(crop.position));
                    const harvested = await harvestCrop(owner, crop.position, crop.cropType);
                    if (harvested && ready(owner)) {
                        await replantCrop(owner, crop.position, crop.cropType);
                        await owner.sleep(200);
                    }
                }
            }

            if (task.useBoneMeal && ready(owner)) {
                for (const cropType of new Set(task.cropTypes)) {
                    if (!ready(owner)) break;
                    await boneMealImmatureCrops(owner, cropType);
                }
            }
        } catch (err) {
            if (owner.current() && err.code !== 'TASK_CANCELLED') emitLog(`农场出错: ${err.message}`);
        } finally {
            if (run === owner) task._isRunning = false;
        }
    };

    function stopCycle() {
        run?.cancel();
        run = null;
        task._isRunning = false;
        if (!task.timer) return;
        clearInterval(task.timer);
        const index = botInstance.timers.indexOf(task.timer);
        if (index >= 0) botInstance.timers.splice(index, 1);
        task.timer = null;
    }

    function startCycle() {
        const owner = run = createTaskRun(botInstance, bot);
        task.timer = setInterval(() => {
            syncWorld();
            void farmCycle(owner);
        }, 20000);
        botInstance.timers ??= [];
        botInstance.timers.push(task.timer);
        void farmCycle(owner);
    }

    const syncWorld = watchWorld(botInstance, () => {
        if (!task.active) return;
        stopCycle();
        startCycle();
    });

    botInstance.getFarmStats = () => {
        const stats = botInstance.farmTask.stats;
        if (!stats.startTime) return null;
        const runTime = (Date.now() - stats.startTime) / 1000 / 60;
        const totalHarvested = Object.values(stats.harvested).reduce((a, b) => a + b, 0);
        const totalPlanted = Object.values(stats.planted).reduce((a, b) => a + b, 0);
        // 当前活动：近 30s 收割过 = 正在干活；否则巡田等作物成熟（让「站着不动」有解释）
        const sinceHarvest = stats.lastHarvest ? Date.now() - stats.lastHarvest.getTime() : Infinity;
        return {
            activity: sinceHarvest < 30000
                ? `收割/补种中（累计 ${totalHarvested}）`
                : '巡田中，等待作物成熟…',
            cropTypes: botInstance.farmTask.cropTypes.map(t => CROP_DATABASE[t]?.name || t).join(', '),
            harvestedByType: stats.harvested,
            plantedByType: stats.planted,
            totalHarvested, totalPlanted,
            boneMealUsed: stats.boneMealUsed,
            runTime: Math.floor(runTime),
            harvestRate: (totalHarvested / Math.max(runTime, 1)).toFixed(2),
            lastHarvest: stats.lastHarvest ? stats.lastHarvest.toLocaleTimeString() : '从未'
        };
    };

    botInstance.toggleAutoFarm = (active, config = {}) => {
        stopCycle();
        botInstance.farmTask.active = active;

        if (config.cropTypes && Array.isArray(config.cropTypes)) {
            botInstance.farmTask.cropTypes = config.cropTypes;
        } else if (config.cropType) {
            botInstance.farmTask.cropTypes = [config.cropType];
        }
        if (config.scanRadius !== undefined) botInstance.farmTask.scanRadius = config.scanRadius;
        if (config.useBoneMeal !== undefined) botInstance.farmTask.useBoneMeal = config.useBoneMeal;
        if (config.autoReplant !== undefined) botInstance.farmTask.autoReplant = config.autoReplant;

        if (active) {
            botInstance.farmTask.stats = { harvested: {}, planted: {}, boneMealUsed: 0, startTime: Date.now(), lastHarvest: null };
            botInstance.farmTask._isRunning = false;

            const cropNames = botInstance.farmTask.cropTypes.map(t => CROP_DATABASE[t]?.name || t).join('、');
            emitLog(`启动自动农场\n  作物: ${cropNames}\n  扫描半径: ${botInstance.farmTask.scanRadius}格\n  自动补种: ${botInstance.farmTask.autoReplant ? '是' : '否'}\n  使用骨粉: ${botInstance.farmTask.useBoneMeal ? '是' : '否'}`);

            startCycle();
        } else {
            const stats = botInstance.getFarmStats();
            if (stats) {
                let detail = '';
                for (const [ct, count] of Object.entries(stats.harvestedByType)) {
                    detail += `    ${CROP_DATABASE[ct]?.name || ct}: 收割${count}个, 种植${stats.plantedByType[ct] || 0}个\n`;
                }
                emitLog(`农场统计\n  运行: ${stats.runTime}分钟\n  总收割: ${stats.totalHarvested}个\n  总种植: ${stats.totalPlanted}个\n${detail}  骨粉: ${stats.boneMealUsed}个\n  效率: ${stats.harvestRate}个/分钟`);
            }
            emitLog(`自动农场已关闭`);
        }
    };

    botInstance.scanFarmland = () => {
        let farmlandIds = null;
        try {
            const mc = botInstance.getMcData?.();
            if (mc?.blocksArray) {
                const ids = mc.blocksArray.filter((b) => b.name.includes('farmland')).map((b) => b.id);
                if (ids.length > 0) farmlandIds = ids;
            }
        } catch (_e) { /* 回退函数谓词 */ }
        const farmlandBlocks = findBlocks(bot, {
            matching: farmlandIds || ((block) => block.name.includes('farmland')),
            maxDistance: botInstance.farmTask.scanRadius,
            count: 512 // MODA-7：上限，避免近无界分配
        });

        if (farmlandBlocks.length === 0) {
            emitLog(`附近没有发现耕地`);
            return null;
        }

        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, avgY = 0;
        farmlandBlocks.forEach(pos => {
            minX = Math.min(minX, pos.x); maxX = Math.max(maxX, pos.x);
            minZ = Math.min(minZ, pos.z); maxZ = Math.max(maxZ, pos.z);
            avgY += pos.y;
        });
        avgY = Math.floor(avgY / farmlandBlocks.length);

        emitLog(`扫描到农田\n  数量: ${farmlandBlocks.length}块\n  范围: (${minX}, ${avgY}, ${minZ}) 到 (${maxX}, ${avgY}, ${maxZ})\n  面积: ${(maxX - minX + 1) * (maxZ - minZ + 1)}格`);
        return { count: farmlandBlocks.length, area: { x1: minX, z1: minZ, x2: maxX, z2: maxZ, y: avgY } };
    };

    botInstance.cleanupHooks = botInstance.cleanupHooks || [];
    botInstance.cleanupHooks.push(() => {
        task.active = false;
        stopCycle();
    });
};
