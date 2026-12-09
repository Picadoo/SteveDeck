'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { goals } = require('mineflayer-pathfinder');

const {
    parseGoal,
    isGoalReached,
    classifyBlock,
    createWorldCache,
    hasLineOfSightGround,
    findGroundPath,
    walkToGoal,
    createLightFollower,
} = require('../src/utils/lightWalk');
const gotoWithTimeout = require('../src/utils/gotoWithTimeout');

const BLOCKS = {
    air: { name: 'air', boundingBox: 'empty', shapes: [] },
    stone: { name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] },
    oak_slab: { name: 'oak_slab', boundingBox: 'block', shapes: [[0, 0, 0, 1, 0.5, 1]] },
    farmland: { name: 'farmland', boundingBox: 'block', shapes: [[0, 0, 0, 1, 0.9375, 1]] },
    water: { name: 'water', isLiquid: true, boundingBox: 'empty', shapes: [] },
    lava: { name: 'lava', isLiquid: true, boundingBox: 'empty', shapes: [] },
    cactus: { name: 'cactus', boundingBox: 'block', shapes: [[0.0625, 0, 0.0625, 0.9375, 1, 0.9375]] },
    oak_fence: { name: 'oak_fence', boundingBox: 'block', shapes: [[0.375, 0, 0.375, 0.625, 1.5, 0.625]] },
    cobblestone_wall: { name: 'cobblestone_wall', boundingBox: 'block', shapes: [[0.25, 0, 0.25, 0.75, 1.5, 0.75]] },
    closed_gate: {
        name: 'oak_fence_gate',
        boundingBox: 'block',
        shapes: [[0, 0, 0.375, 1, 1.5, 0.625]],
        getProperties: () => ({ open: false }),
    },
    open_gate: {
        name: 'oak_fence_gate',
        boundingBox: 'empty',
        shapes: [],
        getProperties: () => ({ open: true }),
    },
    lily_pad: { name: 'lily_pad', boundingBox: 'empty', shapes: [[0.0625, 0, 0.0625, 0.9375, 0.09375, 0.9375]] },
};

function makeWorld(override, opts = {}) {
    const floorY = opts.floorY ?? 63;
    const minCoord = opts.minCoord ?? -128;
    const maxCoord = opts.maxCoord ?? 128;
    return {
        blockAt(p) {
            const x = Math.floor(p.x);
            const y = Math.floor(p.y);
            const z = Math.floor(p.z);
            if (x < minCoord || x > maxCoord || z < minCoord || z > maxCoord) return null;
            const custom = override?.(x, y, z);
            if (custom !== undefined) return custom;
            return y <= floorY ? BLOCKS.stone : BLOCKS.air;
        },
    };
}

function makeKinematicBot(override, opts = {}) {
    const world = makeWorld(override, opts);
    const controlState = {
        forward: false,
        back: false,
        left: false,
        right: false,
        jump: false,
        sprint: false,
        sneak: false,
    };
    const start = opts.start || { x: 0.5, y: 64, z: 0.5 };
    const bot = {
        food: 20,
        controlState,
        entity: {
            position: { x: start.x, y: start.y, z: start.z },
            yaw: 0,
            pitch: 0,
        },
        blockAt: (p) => world.blockAt(p),
        look(yaw, pitch) {
            bot.entity.yaw = yaw;
            bot.entity.pitch = pitch || 0;
            return Promise.resolve();
        },
        setControlState(k, v) {
            controlState[k] = Boolean(v);
        },
    };

    const getSupportTop = (x, y, z) => {
        const bx = Math.floor(x);
        const bz = Math.floor(z);
        const by = Math.floor(y - 0.05);
        for (let cy = by + 1; cy >= by - 1; cy--) {
            const c = classifyBlock(bot.blockAt({ x: bx, y: cy, z: bz }));
            if (c.supportTopY >= 0.35 && cy + c.supportTopY <= y + 0.65) {
                return cy + c.supportTopY;
            }
        }
        return null;
    };

    const canOccupy = (x, y, z) => {
        if (opts.freeze) return false;
        const bx = Math.floor(x);
        const bz = Math.floor(z);
        const fy = Math.floor(y + 0.05);
        const f = classifyBlock(bot.blockAt({ x: bx, y: fy, z: bz }));
        const h = classifyBlock(bot.blockAt({ x: bx, y: fy + 1, z: bz }));
        return f.passable && h.passable;
    };

    const simTimer = setInterval(() => {
        const pos = bot.entity.position;
        if (controlState.jump) {
            const upTarget = pos.y + 1.0;
            if (canOccupy(pos.x, upTarget, pos.z)) {
                pos.y = upTarget;
            }
        }
        if (controlState.forward && !opts.freeze) {
            const speed = (controlState.sprint ? 7.5 : 5.5) * 0.02;
            const nx = pos.x - Math.sin(bot.entity.yaw) * speed;
            const nz = pos.z - Math.cos(bot.entity.yaw) * speed;
            const nxSupport = getSupportTop(nx, pos.y, nz);
            const targetY = nxSupport != null && nxSupport - pos.y <= 0.6 ? Math.max(pos.y, nxSupport) : pos.y;
            if (canOccupy(nx, targetY, nz)) {
                pos.x = nx;
                pos.z = nz;
                pos.y = targetY;
            }
        }
        if (!controlState.jump) {
            const ground = getSupportTop(pos.x, pos.y, pos.z);
            if (ground != null && pos.y > ground) {
                pos.y = Math.max(ground, pos.y - 0.25);
            }
        }
    }, 20);
    simTimer.unref?.();

    const stopSim = () => clearInterval(simTimer);
    return { bot, stopSim };
}

test('parseGoal：兼容 GoalBlock / GoalNear / GoalXZ / GoalFollow 与纯对象，拒绝不支持目标', () => {
    const gb = parseGoal(new goals.GoalBlock(10.8, 64.2, -5.1));
    assert.deepEqual(gb, { type: 'block', x: 10, y: 64, z: -6, range: 0.85 });

    const gn = parseGoal(new goals.GoalNear(3, 64, 4, 2.5));
    assert.equal(gn.type, 'near');
    assert.equal(gn.x, 3);
    assert.equal(gn.range, 2.5);

    const gxz = parseGoal(new goals.GoalXZ(-12, 34));
    assert.deepEqual(gxz, { type: 'xz', x: -12, z: 34, range: 0.9 });

    const ent = { id: 9, position: { x: 1, y: 64, z: 2 } };
    const gf = parseGoal(new goals.GoalFollow(ent, 3));
    assert.equal(gf.type, 'follow');
    assert.equal(gf.entity, ent);
    assert.equal(gf.range, 3);

    const plainNear = parseGoal({ type: 'near', x: 5, y: 64, z: 5, range: 1.5 });
    assert.deepEqual(plainNear, { type: 'near', x: 5, y: 64, z: 5, range: 1.5 });

    assert.equal(parseGoal(new goals.GoalInvert(new goals.GoalBlock(1, 2, 3))), null);
    assert.equal(parseGoal(new goals.GoalCompositeAny()), null);
    assert.equal(parseGoal(new goals.GoalY(64)), null);
    assert.equal(parseGoal({ x: Number.NaN, y: 64, z: 0 }), null);
    assert.equal(parseGoal(null), null);
});

test('findGroundPath：平坦直线走 LOS 快路径（expanded=0, fastPath=true）', async () => {
    const bot = makeWorld();
    const res = await findGroundPath(
        bot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(12, 64, 0)),
    );
    assert.equal(res.status, 'ok');
    assert.equal(res.fastPath, true);
    assert.equal(res.expanded, 0);
    assert.deepEqual(res.waypoints, [{ x: 12, y: 64, z: 0, standY: 64 }]);
});

test('findGroundPath：绕行 U 形墙、岩浆/水/仙人掌/栅栏，穿过打开的栅栏门', async () => {
    const bot = makeWorld((x, y, z) => {
        // U 形石墙围住 z=-2..2 在 x=3 处，需从旁边或水/门绕行
        if (x === 3 && z >= -2 && z <= 2 && (y === 64 || y === 65)) return BLOCKS.stone;
        if (x === 3 && z === 3 && y === 64) return BLOCKS.oak_fence; // 栅栏不可跳过
        if (x === 3 && z === -3 && y === 63) return BLOCKS.lava; // 岩浆不可踩
        if (x === 3 && z === 4 && y === 64) return BLOCKS.closed_gate; // 关着的栅栏门
        if (x === 3 && z === -4 && y === 63) return BLOCKS.water; // 水不可踩
        if (x === 3 && z === 5 && y === 64) return BLOCKS.cactus; // 仙人掌不可踩
        if (x === 3 && z === 6 && y === 64) return BLOCKS.open_gate; // 打开的栅栏门可过
        if (x === 3 && z === -5 && y === 64) return BLOCKS.cobblestone_wall; // 圆石墙不可过
        return undefined;
    });

    const res = await findGroundPath(
        bot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(6, 64, 0)),
    );
    assert.equal(res.status, 'ok');
    assert.equal(res.fastPath, false);
    assert.ok(res.waypoints.length >= 2);
    // 确保绕到了打开的栅栏门 z=6 或两端外围，未穿过封闭障碍 z=-5..5 at x=3
    const crossedWall = res.waypoints.some((w) => w.x === 3 && w.z >= -5 && w.z <= 5);
    assert.equal(crossedWall, false);
});

test('findGroundPath：垂直移动支持 1 格跳跃与头顶空间校验、半砖、耕地与 <=3 格安全跌落', async () => {
    // 1. 1 格台阶（头顶高 2 格被挡则拒绝，清空头顶则可跳）
    const blockedCeilingBot = makeWorld((x, y, z) => {
        if (x >= 2 && z === 0 && y === 64) return BLOCKS.stone; // 升高 1 格平台
        if (x === 1 && z === 0 && y === 66) return BLOCKS.stone; // 起跳点头顶仅 2 格高
        if (z !== 0 && (y === 64 || y === 65)) return BLOCKS.stone; // 限定单通道
        return undefined;
    });
    const blockedRes = await findGroundPath(
        blockedCeilingBot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(3, 65, 0)),
    );
    assert.equal(blockedRes.status, 'no_path');

    const openCeilingBot = makeWorld((x, y, z) => {
        if (x >= 2 && z === 0 && y === 64) return BLOCKS.stone;
        if (z !== 0 && (y === 64 || y === 65)) return BLOCKS.stone;
        return undefined;
    });
    const stepUpRes = await findGroundPath(
        openCeilingBot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(3, 65, 0)),
    );
    assert.equal(stepUpRes.status, 'ok');

    // 2. 半砖（maxY=0.5）与耕地（maxY=0.9375）（单通道强制踏过）
    const slabBot = makeWorld((x, y, z) => {
        if (z !== 0 && (y === 64 || y === 65)) return BLOCKS.stone;
        if (x === 2 && z === 0 && y === 64) return BLOCKS.oak_slab;
        if (x === 3 && z === 0 && y === 63) return BLOCKS.farmland;
        return undefined;
    });
    const slabRes = await findGroundPath(
        slabBot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(3, 64, 0)),
    );
    assert.equal(slabRes.status, 'ok');
    // 站在半砖起点（pos.y = 64.5）也可寻路到目标
    const fromSlabRes = await findGroundPath(
        slabBot,
        { x: 2.5, y: 64.5, z: 0.5 },
        parseGoal(new goals.GoalBlock(5, 64, 0)),
    );
    assert.equal(fromSlabRes.status, 'ok');

    // 3. 3 格安全跌落可行，5 格悬崖拒绝
    const drop3Bot = makeWorld((x, y, z) => {
        if (z !== 0 && y >= 55) return BLOCKS.stone; // 单通道
        if (x >= 2 && y >= 61 && y <= 63) return BLOCKS.air; // y=63 降到 y=60（standY 64 -> 61，落差 3 格）
        return undefined;
    });
    const drop3Res = await findGroundPath(
        drop3Bot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(3, 61, 0)),
    );
    assert.equal(drop3Res.status, 'ok');

    const drop5Bot = makeWorld((x, y, z) => {
        if (z !== 0 && y >= 55) return BLOCKS.stone;
        if (x >= 2 && y >= 59 && y <= 63) return BLOCKS.air; // 落差 5 格
        return undefined;
    });
    const drop5Res = await findGroundPath(
        drop5Bot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(3, 59, 0)),
    );
    assert.equal(drop5Res.status, 'no_path');
});

test('findGroundPath：禁止斜向穿墙角与擦碰角边仙人掌/岩浆', async () => {
    // 封锁直角通路但留斜角 (0,0) -> (1,1)：侧面角格 (1,0) 是石墙、(0,1) 是仙人掌
    const cornerBot = makeWorld((x, y, z) => {
        if (x === 1 && z === 0 && (y === 64 || y === 65)) return BLOCKS.stone;
        if (x === 0 && z === 1 && y === 64) return BLOCKS.cactus;
        if ((x < 0 || z < 0 || x > 1 || z > 1) && (y === 64 || y === 65)) return BLOCKS.stone;
        return undefined;
    });
    const cornerRes = await findGroundPath(
        cornerBot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(1, 64, 1)),
    );
    assert.equal(cornerRes.status, 'no_path');

    // 若角边地砖为岩浆且另一侧为石墙，斜角移动同样被拒绝
    const lavaCornerBot = makeWorld((x, y, z) => {
        if (x === 1 && z === 0 && (y === 64 || y === 65)) return BLOCKS.stone;
        if (x === 0 && z === 1 && y === 63) return BLOCKS.lava;
        if ((x < 0 || z < 0 || x > 1 || z > 1) && (y === 64 || y === 65)) return BLOCKS.stone;
        return undefined;
    });
    const lavaCornerRes = await findGroundPath(
        lavaCornerBot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(1, 64, 1)),
    );
    assert.equal(lavaCornerRes.status, 'no_path');
});

test('findGroundPath：字符串拉直平滑明显减少开阔转弯路径点，超预算返回 partial，全封闭返回 no_path', async () => {
    // 拐过障碍后的长直走廊，平滑应将多格节点压缩
    const corridorBot = makeWorld((x, y, z) => {
        if (x === 1 && z === 0 && (y === 64 || y === 65)) return BLOCKS.stone; // 迫使先绕一格再长距离直线
        return undefined;
    });
    const smoothRes = await findGroundPath(
        corridorBot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(16, 64, 0)),
    );
    assert.equal(smoothRes.status, 'ok');
    assert.ok(smoothRes.waypoints.length <= 4, `平滑后应大幅减少拐点，实际 ${smoothRes.waypoints.length}`);

    // 超预算 / 逼近未加载区块边界：返回 partial
    const worldCache = createWorldCache(corridorBot, 0, 64, 0);
    assert.equal(
        hasLineOfSightGround(worldCache, { x: 0.5, y: 64, z: 0.5 }, { x: 10.5, y: 64, z: 0.5 }),
        false,
    );

    const limitedBot = makeWorld(
        (x, y, z) => (x === 1 && z === 0 && (y === 64 || y === 65) ? BLOCKS.stone : undefined),
        { minCoord: -20, maxCoord: 20 },
    );
    const partialRes = await findGroundPath(
        limitedBot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(19, 64, 0)),
        { maxNodes: 8 },
    );
    assert.equal(partialRes.status, 'partial');
    assert.equal(partialRes.partial, true);
    assert.ok(partialRes.waypoints.length >= 1);

    // 全封闭空间返回 no_path
    const boxedBot = makeWorld((x, y, z) => {
        if (Math.max(Math.abs(x), Math.abs(z)) === 1 && (y === 64 || y === 65)) return BLOCKS.stone;
        return undefined;
    });
    const noPathRes = await findGroundPath(
        boxedBot,
        { x: 0.5, y: 64, z: 0.5 },
        parseGoal(new goals.GoalBlock(6, 64, 0)),
    );
    assert.equal(noPathRes.status, 'no_path');
});

test('walkToGoal：端到端走到目标且绝不触碰 bot.pathfinder 懒加载；stopLightWalk 可即时取消并释放按键', async () => {
    const { bot, stopSim } = makeKinematicBot((x, y, z) => {
        if (x === 2 && z === 0 && (y === 64 || y === 65)) return BLOCKS.stone; // 绕柱
        return undefined;
    });
    let pathfinderAccessed = false;
    Object.defineProperty(bot, 'pathfinder', {
        configurable: true,
        get() {
            pathfinderAccessed = true;
            throw new Error('不应唤醒懒加载 pathfinder');
        },
    });
    const inst = {
        config: { settings: {} },
        _lightWalkActive: false,
        _activeLightWalk: null,
        stopLightWalk() {
            this._activeLightWalk?.cancel?.();
            this._activeLightWalk = null;
            this._lightWalkActive = false;
        },
        wakePhysics() {},
        restoreChunkRetention() {},
    };

    try {
        const res = await walkToGoal(bot, new goals.GoalBlock(5, 64, 0), { timeoutMs: 5000, botInstance: inst });
        assert.equal(res.ok, true);
        assert.equal(pathfinderAccessed, false, 'walkToGoal 全程不得触发 bot.pathfinder getter');
        assert.equal(inst._lightWalkActive, false);
        assert.ok(isGoalReached(bot.entity.position, parseGoal(new goals.GoalBlock(5, 64, 0))));
        assert.equal(bot.controlState.forward, false);
        assert.equal(bot.controlState.jump, false);
        assert.equal(bot.controlState.sprint, false);

        // 测试取消：走到一半触发 stopLightWalk()
        bot.entity.position = { x: 0.5, y: 64, z: 0.5 };
        setTimeout(() => inst.stopLightWalk(), 80);
        const cancelRes = await walkToGoal(bot, new goals.GoalBlock(15, 64, 0), { timeoutMs: 5000, botInstance: inst });
        assert.equal(cancelRes.ok, false);
        assert.equal(cancelRes.reason, 'cancelled');
        assert.equal(bot.controlState.forward, false);
        assert.equal(bot.controlState.sprint, false);
    } finally {
        stopSim();
    }
});

test('walkToGoal & createLightFollower：卡死 3 阶段兜底与轻量跟随无缝切回 pathfinder', async () => {
    // 冻结移动模拟完全卡死
    const { bot, stopSim } = makeKinematicBot(undefined, { freeze: true });
    try {
        const res = await walkToGoal(bot, new goals.GoalBlock(4, 64, 0), { timeoutMs: 4000 });
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'stuck');
        assert.equal(bot.controlState.forward, false);
    } finally {
        stopSim();
    }

    // 轻量跟随在被水隔离时触发 onFallback
    const { bot: followBot, stopSim: stopFollowSim } = makeKinematicBot((x, y) => (x === 3 && y === 63 ? BLOCKS.water : undefined));
    const isolatedTarget = { id: 77, position: { x: 6.5, y: 64, z: 0.5 } };
    try {
        let fallbackReason = null;
        await new Promise((resolve) => {
            const worldWallBot = followBot;
            // 把 x=3 整列水墙封住，迫使 lightWalk 返回 no_path 触发 fallback
            const origBlockAt = worldWallBot.blockAt;
            worldWallBot.blockAt = (p) => (Math.floor(p.x) === 3 && Math.floor(p.y) === 63 ? BLOCKS.water : origBlockAt(p));
            const follower = createLightFollower(worldWallBot, { _activeLightWalk: null }, isolatedTarget, 2, {
                onFallback(reason) {
                    fallbackReason = reason;
                    follower.stop();
                    resolve();
                },
            });
            setTimeout(() => {
                follower.stop();
                resolve();
            }, 1500);
        });
        assert.equal(fallbackReason, 'no_path');
    } finally {
        stopFollowSim();
    }
});

test('gotoWithTimeout：常规移动零懒加载走 lightWalk；不可达/forcePathfinder/allowDig/mock bot 自动切 pathfinder', async () => {
    // 1. 常规平坦地面：不触发 pathfinder getter
    const { bot, stopSim } = makeKinematicBot();
    let getterHits = 0;
    Object.defineProperty(bot, 'pathfinder', {
        configurable: true,
        get() {
            getterHits++;
            return {
                goto: async () => {},
                setGoal: () => {},
                setMovements: () => {},
            };
        },
    });
    try {
        await gotoWithTimeout(bot, new goals.GoalBlock(3, 64, 0), 5000, { botInstance: { config: { settings: {} } } });
        assert.equal(getterHits, 0, '常规可走目标不应触碰 pathfinder getter');
    } finally {
        stopSim();
    }

    // 2. 四周环水不可达：自动回退 pathfinder.goto
    const { bot: waterBot, stopSim: stopWaterSim } = makeKinematicBot((x, y, z) => {
        if (Math.max(Math.abs(x), Math.abs(z)) === 1 && y === 63) return BLOCKS.water;
        return undefined;
    });
    let fallbackCalled = 0;
    let appliedNoDig = false;
    waterBot.pathfinder = {
        setMovements(mv) {
            if (mv && mv.canDig === false && mv.allow1by1towers === false) appliedNoDig = true;
        },
        goto: async () => { fallbackCalled++; },
        setGoal: () => {},
    };
    const fakeInst = {
        config: { settings: {} },
        makeMovements: () => ({ canDig: true, allow1by1towers: true, scafoldingBlocks: [1] }),
    };
    try {
        await gotoWithTimeout(waterBot, new goals.GoalBlock(5, 64, 0), 5000, { botInstance: fakeInst, noDig: true });
        assert.equal(fallbackCalled, 1);
        assert.equal(appliedNoDig, true);
    } finally {
        stopWaterSim();
    }

    // 3. forcePathfinder / allowDig=true 直接走 pathfinder
    const { bot: digBot, stopSim: stopDigSim } = makeKinematicBot();
    let directPfCalls = 0;
    digBot.pathfinder = {
        goto: async () => { directPfCalls++; },
        setGoal: () => {},
    };
    try {
        await gotoWithTimeout(digBot, new goals.GoalBlock(3, 64, 0), 5000, { forcePathfinder: true });
        await gotoWithTimeout(digBot, new goals.GoalBlock(3, 64, 0), 5000, {
            botInstance: { config: { settings: { allowDig: true } } },
        });
        assert.equal(directPfCalls, 2);
    } finally {
        stopDigSim();
    }

    // 4. 极简 mock bot（无 blockAt / setControlState）直接走 pathfinder
    let mockCalls = 0;
    const mockBot = {
        pathfinder: {
            goto: async () => { mockCalls++; },
            setGoal: () => {},
        },
    };
    await gotoWithTimeout(mockBot, new goals.GoalBlock(1, 64, 1), 2000);
    assert.equal(mockCalls, 1);
});
