'use strict';

require('./isolateData.cjs');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { performance } = require('node:perf_hooks');
const { compileFunction } = require('node:vm');
const { Vec3 } = require('vec3');
const names = require('../src/utils/entityName');
const taskRun = require('../src/utils/taskRun');

const seed = 20261213;
const filename = require.resolve('../src/modules/mob_hunter');
const originalBlob = '4a2df054739ea2f8141e4d534c1de9127528965d';
const current = readFileSync(filename, 'utf8');
const original = () => execFileSync('git', ['cat-file', 'blob', originalBlob], {
    cwd: __dirname, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
});

function randomSource(state = seed) {
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

function fixture(source = current, counts) {
    const clock = { now: 100000 };
    const messages = [];
    const attacks = [];
    const bot = Object.assign(new EventEmitter(), {
        username: 'hunter', entity: { id: 1, position: new Vec3(0, 64, 0), yaw: 0 }, entities: {},
        look() {}, lookAt() {}, setControlState() {}, attack(entity) { attacks.push(entity.id); },
        pathfinder: { goal: null, setMovements() {}, setGoal(goal) { this.goal = goal; } },
    });
    const inst = {
        bot, timers: [], cleanupHooks: [], _epoch: 1, _worldEpoch: 1,
        uiLog(message) { messages.push(message); }, makeMovements: () => ({}),
    };
    const dependencies = {
        '../utils/entityList': require('../src/utils/entityList'),
        vec3: Vec3, '../utils/taskRun': taskRun, '../utils/entityName': names,
        '../utils/monitorParse': require('../src/utils/monitorParse'),
        '../adapters': { getServerAdapter: () => null },
        'mineflayer-pathfinder': { goals: { GoalFollow: class {}, GoalBlock: class {} } },
    };
    if (counts) {
        Object.assign(counts, { scans: 0, names: 0, strips: 0, lookups: 0, distances: 0, sorts: 0 });
        bot.entities = new Proxy({}, {
            ownKeys(target) { counts.scans++; return Reflect.ownKeys(target); },
        });
        dependencies['../utils/entityName'] = {
            ...names,
            entityDisplayName(...args) { counts.names++; return names.entityDisplayName(...args); },
            stripMcCodes(text) { counts.strips++; return names.stripMcCodes(text); },
            HologramIndex: class extends names.HologramIndex {
                getLookup() {
                    const find = super.getLookup();
                    return entity => { counts.lookups++; return find(entity); };
                }
            },
        };
    }
    const schedule = (callback, ms) => ({ callback, ms });
    const cancel = handle => { handle.cancelled = true; };
    const scope = {
        module: {}, require(request) {
            if (!Object.hasOwn(dependencies, request)) throw Error(`Unexpected dependency ${request}`);
            return dependencies[request];
        },
        Date: { now: () => clock.now }, Math: Object.assign(Object.create(Math), { random: randomSource() }),
        setInterval: schedule, clearInterval: cancel, setTimeout: schedule, clearTimeout: cancel, Intl: undefined,
    };
    compileFunction(source, Object.keys(scope), { filename })(...Object.values(scope));
    scope.module.exports(inst);
    const task = inst.mobHunterTask;
    const tick = async (ms = 350) => {
        clock.now += ms;
        task.timer.callback();
        await new Promise(resolve => setImmediate(resolve));
    };
    const cleanup = () => { for (const hook of inst.cleanupHooks.splice(0)) hook(); };
    return { inst, bot, task, clock, tick, messages, attacks, cleanup };
}

function scene(kind, source, counts) {
    const world = fixture(source, counts);
    const { bot, inst } = world;
    const random = randomSource();
    const absent = kind === 'absent' || kind === 'json';
    for (let index = 0; index < 300; index++) {
        const position = new Vec3((index % 20) * 2 - 20, 64, Math.floor(index / 20) * 2 - 14);
        const id = index + 2;
        bot.entities[id] = {
            id, name: 'zombie', type: 'mob', position, health: 1 + Math.floor(random() * 20),
        };
        if (absent) {
            const text = `§c标牌${index}`;
            bot.entities[id + 500] = {
                id: id + 500, name: 'armor_stand', type: 'object', position: position.offset(0, 2, 0),
                metadata: { 2: kind === 'json' ? JSON.stringify({ text }) : text },
            };
        }
    }
    if (kind === 'contested') {
        for (let index = 0; index < 96; index++) {
            const id = index + 1000;
            const position = index < 80 ? new Vec3(random() * 40 - 20, 64, 24 + random() * 10)
                : new Vec3((index % 4) * 10 - 15, 64, Math.floor((index - 80) / 4) * 8 - 12);
            if (counts) position.distanceTo = other => {
                counts.distances++;
                return Vec3.prototype.distanceTo.call(position, other);
            };
            bot.entities[id] = { id, username: `p${index}`, type: 'player', position };
        }
    }
    const result = inst.toggleMobHunter(true, {
        mode: absent ? 'keyword' : 'all_mobs', keywords: ['§a指定名称', ' BOSS ', '守卫', '精英'],
        safetyEnabled: false, singleTargetFocus: kind === 'focus',
    });
    assert.ok(result.success);
    return world;
}

async function measure(kind, variants) {
    const rows = [];
    let expected;
    for (const [version, source] of Object.entries(variants)) {
        const counts = {};
        const sample = scene(kind, source, counts);
        const sort = Array.prototype.sort;
        try {
            Array.prototype.sort = function (...args) { counts.sorts++; return sort.apply(this, args); };
            await sample.tick();
            if (!sample.task.currentTarget) {
                await sample.tick(10000);
                assert.ok(sample.messages.at(-1).startsWith('追怪诊断'));
            }
        } finally {
            Array.prototype.sort = sort;
        }
        const target = sample.task.currentTarget?.id ?? null;
        if (expected === undefined) expected = target;
        assert.equal(target, expected);
        assert.equal(target === null, ['absent', 'json', 'contested'].includes(kind));
        sample.cleanup();
        rows.push({ version, counts, world: scene(kind, source), times: [] });
    }
    for (let round = 0; round < 11; round++) {
        for (const { world, times } of rows) {
            const start = performance.now();
            for (let iteration = 0; iteration < 100; iteration++) {
                await world.tick();
                if (world.task.currentTarget) world.bot.emit('entityGone', world.task.currentTarget);
            }
            if (round >= 2) times.push(performance.now() - start);
            assert.equal(world.messages.filter(text => text.startsWith('锁定目标')).length,
                expected === null ? 0 : (round + 1) * 100);
        }
        rows.reverse();
    }
    for (const { version, counts, world, times } of rows.reverse()) {
        world.cleanup();
        times.sort((left, right) => left - right);
        console.log(kind, version, `target=${expected} median_ms=${times[4].toFixed(3)}`, JSON.stringify(counts));
    }
}

async function main() {
    const variants = process.argv.includes('--compare') ? { original: original(), current } : { current };
    console.log(`node=${process.version} seed=${seed} rounds=9 ticks=100 counters=1_search_or_2_misses_with_diagnostic`);
    for (const kind of ['absent', 'json', 'contested', 'nearest', 'focus']) await measure(kind, variants);
}

module.exports = { current, original, randomSource, fixture, scene };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
