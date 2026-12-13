'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { current, original, randomSource, fixture, scene } = require('./hunterBench.cjs');

const mob = (id, xCoord, zCoord = 0) => ({
    id, type: 'mob', name: 'zombie', position: new Vec3(xCoord, 64, zCoord),
});
const player = (id, xCoord, zCoord) => ({
    ...mob(id, xCoord, zCoord), type: 'player', username: `p${id}`,
});
const stand = (id, position, text) => ({
    id, type: 'object', name: 'armor_stand', position, metadata: { 2: text },
});

test('无匹配时每轮只枚举一次，仅诊断查询无关名牌，名牌改名后立即可选', async context => {
    const counts = {};
    const world = scene('json', current, counts);
    context.after(world.cleanup);
    const { task, bot, tick, messages } = world;
    await tick();
    assert.equal(task.currentTarget, null);
    assert.equal(counts.scans, 1);
    assert.equal(counts.strips, 4);
    assert.equal(counts.lookups, 0);
    await tick(10000);
    assert.equal(counts.scans, 2);
    assert.equal(counts.lookups, 300);
    assert.equal(counts.strips, 8);
    assert.equal(counts.names, 1200);
    assert.match(messages.at(-1), /^追怪诊断: 看到 zombie〔名牌:标牌0〕/);
    bot.entities[502].metadata[2] = '{"text":"§bBoss"}';
    await tick();
    assert.equal(task.currentTarget, bot.entities[2]);
});

test('关键词与黑名单的空格规则、名牌遮挡、可变组件与回退名均保留', async context => {
    const { inst, task, bot, tick, cleanup } = fixture();
    context.after(cleanup);
    const target = mob(2, -4);
    const near = stand(3, target.position.offset(0, 2, 0), '普通');
    const far = stand(4, target.position.offset(1, 2, 0), '§eBOSS');
    near.type = 'mob';
    bot.entities = { 2: target, 3: near, 4: far };
    inst.toggleMobHunter(true, { keywords: [' §aboss '] });
    await tick();
    assert.equal(task.currentTarget, null);
    near.metadata[2] = { value: { text: '普通', extra: [{ text: '小怪' }] } };
    await tick();
    assert.equal(task.currentTarget, null);
    near.metadata[2].value.extra[0].text = 'Boss';
    await tick();
    assert.equal(task.currentTarget, target);
    bot.emit('entityGone', target);
    near.metadata[2] = '{"text":""}';
    near.customName = '普通';
    await tick();
    assert.equal(task.currentTarget, null);
    near.customName = 'Boss';
    await tick();
    assert.equal(task.currentTarget, target);
    inst.toggleMobHunter(true, { mode: 'all_mobs', blacklist: [' boss '] });
    await tick();
    assert.equal(task.currentTarget, target);
    task.blacklist[0] = '§cBOSS';
    await tick();
    assert.equal(task.currentTarget, null);
    near.position.x += 4;
    far.position.x += 4;
    await tick();
    assert.equal(task.currentTarget, target);
});

test('metadata 或槽位 getter 抛错时仍按原顺序回退，并淘汰旧名牌', async context => {
    const { inst, bot, task, tick, cleanup } = fixture();
    context.after(cleanup);
    const target = bot.entities[2] = mob(2, 4);
    target.metadata = { 2: '普通' };
    target.customName = '§cBoss';
    target.displayName = '替代名';
    inst.toggleMobHunter(true, { keywords: ['boss'], singleTargetFocus: true });
    await tick();
    assert.equal(task.currentTarget, null);
    let reads = 0;
    Object.defineProperty(target, 'metadata', {
        configurable: true, get() { reads++; throw Error('metadata'); },
    });
    bot.entities[3] = { ...mob(3, 3), get metadata() { throw Error('ignored metadata'); } };
    await tick();
    assert.equal(task.currentTarget, target);
    assert.equal(reads, 2);
    assert.equal(inst.getMobHunterStats().currentTarget, 'Boss');
    delete target.metadata;
    target.metadata = { get 2() { throw Error('slot'); } };
    delete target.customName;
    task.keywords[0] = '替代名';
    await tick();
    assert.equal(task.currentTarget, target);
    assert.equal(inst.getMobHunterStats().currentTarget, '替代名');
});

test('超长 metadata 不缓存、不截断，恢复短文本时重新解析', async context => {
    const counts = {};
    const { inst, bot, task, tick, cleanup } = fixture(current, counts);
    context.after(cleanup);
    const target = bot.entities[2] = mob(2, 4);
    target.metadata = { 2: '普通' };
    inst.toggleMobHunter(true, { keywords: ['Boss'] });
    await tick();
    await tick();
    assert.equal(counts.names, 1);
    const long = '怪'.repeat(1025);
    target.metadata[2] = long;
    await tick();
    await tick();
    assert.equal(counts.names, 3);
    target.metadata[2] = '普通';
    await tick();
    assert.equal(counts.names, 4);
    target.metadata[2] = `${long}Boss`;
    await tick();
    assert.equal(task.currentTarget, target);
    assert.equal(inst.getMobHunterStats().currentTarget, `${long}Boss`);
});

test('击杀统计限制动态怪名，保留既有计数、原型同名键与总数，重启后重新计数', async context => {
    const { inst, bot, tick, cleanup } = fixture();
    context.after(cleanup);
    const start = () => inst.toggleMobHunter(true, { mode: 'all_mobs', blacklist: [], safetyEnabled: false });
    const kill = async name => {
        const target = bot.entities[2] = { ...mob(2, 4), metadata: { 2: name } };
        await tick();
        await tick(1000);
        bot.emit('entityDead', target);
        bot.emit('entityGone', target);
    };
    start();
    await kill('__proto__');
    await kill('constructor');
    await kill('怪'.repeat(121));
    for (let index = 0; index < 600; index++) await kill(`怪${index}`);
    await kill('怪0');
    const { killsByType, totalKills } = inst.getMobHunterStats();
    assert.equal(totalKills, 604);
    assert.equal(Object.keys(killsByType).length, 501);
    assert.equal(Object.getPrototypeOf(killsByType), Object.prototype);
    assert.equal(Object.getOwnPropertyDescriptor(killsByType, '__proto__').value, 1);
    assert.equal(killsByType.constructor, 1);
    assert.equal(killsByType['怪0'], 2);
    assert.equal(killsByType['其他（合并）'], 103);
    assert.equal(Object.values(killsByType).reduce((sum, count) => sum + count, 0), totalKills);
    start();
    await kill('怪599');
    assert.deepEqual(inst.getMobHunterStats().killsByType, { '怪599': 1 });
});

test('等距稳定选择，专注模式按血量、距离、原顺序选取，并尊重固定目标和范围', async context => {
    const { inst, bot, task, tick, cleanup } = fixture();
    context.after(cleanup);
    bot.entities = { 2: mob(2, -32), 3: mob(3, 32), 4: mob(4, -64), 5: mob(5, 64.01) };
    const start = async config => {
        inst.toggleMobHunter(true, { mode: 'all_mobs', ...config });
        await tick();
        return task.currentTarget?.id;
    };
    assert.equal(await start({ singleTargetFocus: false }), 2);
    assert.equal(await start({ singleTargetFocus: true }), 2);
    bot.entities[3].metadata = { 7: 3, 6: 1 };
    bot.entities[4].metadata = { 6: 2 };
    bot.entities[5].health = 1;
    assert.equal(await start({}), 4);
    assert.equal(task.preferredTargetId, 4);
    bot.entities[3].metadata[7] = 2;
    assert.equal(await start({}), 3);
    assert.equal(await start({ preferredTargetId: 2 }), 2);
    assert.equal(await start({ preferredTargetId: 5 }), undefined);
    assert.equal(task.preferredTargetId, 5);
    bot.entities[2] = { ...mob(2, 4), get metadata() { throw Error('unavailable'); } };
    bot.entities[3].health = 1;
    assert.equal(await start({ preferredTargetId: null }), 3);
});

test('多人让位覆盖负坐标、跨格和三维 8 格边界，禁用安全暂停仍然让位', async context => {
    const counts = {};
    const { inst, bot, task, tick, cleanup } = scene('contested', current, counts);
    context.after(cleanup);
    await tick();
    assert.equal(task.currentTarget, null);
    assert.ok(counts.distances < 2000);
    bot.entities = {};
    for (let id = 2; id <= 21; id++) bot.entities[id] = mob(id, 16);
    for (let id = 30; id <= 50; id++) bot.entities[id] = player(id, 24, 0);
    const target = bot.entities[22] = mob(22, -18.25);
    const rival = bot.entities[51] = player(51, -10.25, 0);
    inst.toggleMobHunter(true, { mode: 'all_mobs', safetyEnabled: false });
    await tick();
    assert.equal(task.currentTarget, null);
    rival.position.y += 0.001;
    await tick();
    assert.equal(task.currentTarget, target);
});

test('受伤事件共用 150ms 玩家列表，逐只让位 5 秒，安全暂停和恢复重新检测', async context => {
    const counts = {};
    const { inst, bot, task, clock, tick, cleanup } = fixture(current, counts);
    context.after(cleanup);
    const first = bot.entities[2] = mob(2, 4);
    const second = bot.entities[3] = mob(3, 5);
    const rival = bot.entities[4] = player(4, 14, 0);
    inst.toggleMobHunter(true, { mode: 'all_mobs' });
    await tick();
    assert.equal(task.currentTarget, first);
    bot.emit('entityHurt', first);
    bot.emit('entityHurt', second);
    assert.equal(counts.scans, 2);
    assert.equal(task.currentTarget, null);
    rival.position.x = 16;
    await tick(4999);
    assert.equal(task.currentTarget, null);
    await tick(1);
    assert.equal(task.currentTarget, first);
    task.safetyCheckTimer.callback();
    assert.equal(task.pausedByPlayer, true);
    assert.equal(task.currentTarget, null);
    rival.position.x += 0.01;
    clock.now += 2000;
    task.safetyCheckTimer.callback();
    await tick(4999);
    assert.equal(task.currentTarget, null);
    await tick(5001);
    assert.equal(task.currentTarget, first);
    assert.equal(task.stats.playersDetected, 1);
});

test('转向期间玩家进入安全半径，攻击前重新检查当下的实体表', async context => {
    const { inst, bot, task, tick, attacks, cleanup } = fixture();
    context.after(cleanup);
    const target = bot.entities[2] = mob(2, 4);
    inst.toggleMobHunter(true, { mode: 'all_mobs' });
    await tick();
    assert.equal(task.currentTarget, target);
    bot.lookAt = () => { bot.entities[3] = player(3, 16, 0); };
    await tick(500);
    assert.deepEqual(attacks, []);
    bot.lookAt = () => {};
    delete bot.entities[3];
    await tick(500);
    assert.deepEqual(attacks, [2]);
});

test('连续运行中回收超时目标、名牌坐标、受伤记录和玩家缓存', { skip: !global.gc }, async context => {
    const { inst, bot, task, clock, tick, cleanup } = fixture();
    context.after(cleanup);
    inst.toggleMobHunter(true, { mode: 'all_mobs', safetyEnabled: false, chaseTimeout: 1000 });
    async function populate() {
        const target = bot.entities[2] = mob(2, 24);
        const rival = bot.entities[3] = player(3, 12, 0);
        const hurt = bot.entities[4] = mob(4, 13);
        const label = bot.entities[5] = stand(5, target.position.offset(0, 2, 0), 'Boss');
        bot.emit('entityHurt', hurt);
        await tick();
        assert.equal(task.currentTarget, target);
        await tick(1000);
        assert.equal(task.currentTarget, null);
        bot.entities = {};
        return [target, rival, hurt, label, label.position].map(value => new WeakRef(value));
    }
    const references = [];
    for (let round = 0; round < 64; round++) {
        references.push(...await populate());
        clock.now += 32000;
        task.safetyCheckTimer.callback();
    }
    await new Promise(resolve => setImmediate(resolve));
    global.gc();
    assert.equal(references.filter(ref => ref.deref()).length, 0);
    assert.equal(task.active, true);
    cleanup();
    assert.equal(inst.timers.length, 0);
    assert.deepEqual(bot.eventNames(), []);
});

async function replay(source) {
    const { inst, bot, task, tick, messages, cleanup } = fixture(source);
    const random = randomSource();
    const pick = options => options[Math.floor(random() * options.length)];
    const trace = [];
    const texts = [undefined, '§eBoss', '普通', '{"text":"§bBoss"}', { value: { text: 'Wolf' } }, '§a'];
    try {
        for (let round = 0; round < 512; round++) {
            bot.entities = {};
            for (let id = 2; id <= 81; id++) {
                const entity = mob(id, Math.floor(random() * 80) - 40, Math.floor(random() * 40) - 20);
                entity.name = pick(['wolf', 'zombie', 'Boss', 'sheep']);
                entity.type = pick(['mob', 'mob', 'hostile', 'object', 'orb', 'other', undefined]);
                entity.health = pick([undefined, 0, 1, 4, 4, 10, NaN]);
                entity.metadata = { 2: pick(texts), 7: pick([undefined, 2, 3]), 6: 1 };
                if (random() < 0.1) entity.isValid = false;
                if (random() < 0.1) entity.username = 'npc';
                bot.entities[id] = entity;
                if (random() < 0.4) {
                    const position = entity.position.offset(pick([0, 1, 1.6]), pick([-0.5, 2, 3.2]), 0);
                    bot.entities[id + 100] = stand(id + 100, position, pick(texts));
                }
            }
            const playerCount = pick([0, 1, 16, 17, 64]);
            for (let id = 200; id < 200 + playerCount; id++) {
                bot.entities[id] = player(id, random() * 64 - 32, random() * 48 - 24);
            }
            inst.toggleMobHunter(true, {
                mode: pick(['keyword', 'all_mobs']), keywords: pick([[' wolf ', 'Boss'], ['未知'], ['§e']]),
                blacklist: pick([[], ['Wolf'], ['§fBoss', ' zombie ']]), singleTargetFocus: random() < 0.5,
                preferredTargetId: pick([null, null, 3]), safetyEnabled: false,
                huntArea: pick([null, { center: { x: 0, y: 64, z: 0 }, radius: 25 },
                    { x1: -5, x2: 30, y1: 63, y2: 65, z1: -20, z2: 20 }]),
            });
            messages.length = 0;
            await tick();
            if (!task.currentTarget) await tick(10000);
            assert.ok(messages.length > 0, `round ${round}`);
            trace.push([task.currentTarget?.id, task.preferredTargetId, ...messages]);
        }
    } finally {
        cleanup();
    }
    return trace;
}

if (process.env.HUNTER_COMPARE === '1') {
    test('固定种子 512 组混合实体与原始版本逐轮对照', async () => {
        const baseline = await replay(original());
        const actual = await replay(current);
        for (const [round, expected] of baseline.entries()) assert.deepEqual(actual[round], expected, `round ${round}`);
    });
}
