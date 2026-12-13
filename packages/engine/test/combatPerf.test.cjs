'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { compileFunction } = require('node:vm');

const filename = join(__dirname, '../src/modules/combat.js');
const load = compileFunction(readFileSync(filename, 'utf8'),
    ['require', 'module', 'setInterval', 'clearInterval'], { filename });
const flush = () => new Promise(resolve => setImmediate(resolve));

function point(x, y = 0, z = 0) {
    return {
        x, y, z,
        offset(dx, dy, dz) { return point(this.x + dx, this.y + dy, this.z + dz); },
        distanceTo(other) { return Math.sqrt((this.x - other.x) ** 2 + (this.y - other.y) ** 2 + (this.z - other.z) ** 2); }
    };
}

function mob(id, distance, extra) {
    return { id, type: 'mob', name: `mob${id}`, position: point(distance), health: 20, ...extra };
}

function fixture(config = {}, policy) {
    const hits = [];
    const waits = [];
    const timers = new Set();
    const bot = {
        version: '1.12.2', entity: mob(0, 0), entities: {},
        lookAt() {}, attack(target) { hits.push(target); }
    };
    const instance = {
        bot, combatConfig: { enabled: true, ...config },
        uiLog(message) { assert.fail(message); }
    };
    const stubs = {
        '../utils/entityList': require('../src/utils/entityList'),
        '../utils/taskRun': {
            watchWorld: () => () => {},
            createTaskRun() {
                let active = true;
                return {
                    current: () => active,
                    cancel() { active = false; },
                    wait(action, timeout, label) {
                        waits.push([label, timeout]);
                        return action();
                    }
                };
            }
        },
        '../utils/entityName': {
            entityDisplayName: target => target.name,
            isArmorStand: target => target.name === 'armor_stand'
        },
        '../adapters': { getServerAdapter: () => ({ combatPolicy: () => policy }) }
    };
    const holder = {};
    load(key => {
        assert.ok(Object.hasOwn(stubs, key), key);
        return stubs[key];
    }, holder, (tick, delay) => {
        assert.equal(delay, 400);
        timers.add(tick);
        return tick;
    }, timer => timers.delete(timer));
    holder.exports(instance);
    const tick = () => {
        assert.equal(timers.size, 1);
        timers.values().next().value();
    };
    return { instance, bot, waits, timers, hits, tick };
}

test('dense selection matches a stable distance sort for bounded and legacy limits', async () => {
    const { bot, instance, hits, tick } = fixture({ range: 5, attackPlayers: true });
    let seed = 7341;
    const coordinate = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed >>> 16) % 11 - 5;
    };
    const types = ['player', 'mob', 'animal', 'hostile', 'object'];
    for (let id = 2048; id > 0; id--) {
        bot.entities[id] = mob(id, 0, {
            type: types[id % types.length], position: point(coordinate(), coordinate(), coordinate()),
            isValid: id % 13 !== 0, health: id % 17 === 0 ? 0 : 20
        });
    }
    const sorted = Object.values(bot.entities)
        .filter(target => target.isValid && target.health > 0 && target.type !== 'object')
        .map(target => ({ target, distance: bot.entity.position.distanceTo(target.position) }))
        .filter(entry => entry.distance <= 5)
        .sort((left, right) => left.distance - right.distance);
    for (const limit of [1, 2, 10, 11, 0, -1, 2.5, '3', NaN, Infinity]) {
        hits.length = 0;
        instance.combatConfig.maxTargets = limit;
        tick();
        await flush();
        const expected = sorted.slice(0, limit);
        assert.equal(hits.length, expected.length);
        expected.forEach((entry, index) => { assert.equal(hits[index], entry.target); });
        assert.deepEqual(instance.getCombatStats().targetEntityIds, hits.map(target => target.id));
    }
});

test('inclusive range, stable ties and protection checks survive repeated eviction', async () => {
    const seen = [];
    const { bot, hits, tick } = fixture({ range: 4 }, {
        ready: () => true,
        accepts(target) { seen.push(target.id); return target.id !== 6; }
    });
    bot.entities = {
        0: bot.entity, 1: mob(1, 4), 2: mob(2, -4), 3: mob(3, 4), 4: mob(4, 3), 5: mob(5, -3),
        6: mob(6, 1), 7: mob(7, 3), 8: mob(8, 2), 9: mob(9, -2), 10: mob(10, 2),
        11: mob(11, 1, { health: undefined, metadata: { 7: 0, 6: 20 } }),
        12: mob(12, 1, { name: 'armor_stand' }), 13: mob(13, 0, { type: 'player' }),
        14: mob(14, NaN), 15: mob(15, 1, { position: null }), 16: mob(16, 1, { isValid: false }),
        17: mob(17, 1, { health: undefined, metadata: { 6: 0 } }), 18: null
    };
    tick();
    await flush();
    assert.deepEqual(seen, [1, 2, 4, 5, 6, 8, 9, 13, 8, 8, 9, 9]);
    assert.deepEqual(hits, [bot.entities[8], bot.entities[9]]);
});

test('each scan snapshots membership but checks live identity, position and policy', async () => {
    const replacement = mob(2, 0.25);
    let changed = false;
    const { bot, hits, tick } = fixture({}, {
        ready: () => true,
        accepts(target) {
            if (!changed && target.id === 1) {
                changed = true;
                bot.entities[2] = replacement;
                bot.entities[3].position.x = 1;
                bot.entities[4] = mob(4, 0);
            }
            return true;
        }
    });
    bot.entities = { 1: mob(1, 3), 2: mob(2, 2), 3: mob(3, 9) };
    tick();
    await flush();
    assert.deepEqual(hits, [bot.entities[3], bot.entities[1]]);
    delete bot.entities[1];
    tick();
    await flush();
    assert.equal(hits[2], bot.entities[4]);
    assert.equal(hits[3], replacement);
    bot.entities = { 2: mob(2, 2) };
    tick();
    await flush();
    assert.equal(hits[4], bot.entities[2]);
});

test('turns are serialized and revalidate replacement, range and policy before attacking', async () => {
    let denied;
    let release;
    const { bot, tick, hits, waits, instance } = fixture({ maxTargets: 4 }, {
        ready: () => true, accepts: target => target.id !== denied
    });
    bot.entities = { 1: mob(1, 1), 2: mob(2, 2), 3: mob(3, 3), 4: mob(4, 4) };
    bot.lookAt = () => new Promise(resolve => { release = resolve; });
    tick();
    tick();
    assert.deepEqual(waits, [['转向', 3000]]);
    bot.entities[1] = mob(1, 1);
    release();
    await flush();
    bot.entities[2].position.x = 6;
    release();
    await flush();
    denied = 3;
    release();
    await flush();
    release();
    await flush();
    assert.deepEqual(waits, [...Array(4).fill(['转向', 3000]), ['攻击', 3000]]);
    assert.deepEqual(hits, [bot.entities[4]]);
    assert.deepEqual(instance.getCombatStats().targetEntityIds, [4]);
});

test('idle and blocked ticks do not wait, cancelled attacks do not update a new run', async () => {
    let ready = false;
    let release;
    const { bot, instance, tick, timers, waits } = fixture({ enabled: false }, {
        ready: () => ready, accepts: () => true
    });
    assert.equal(timers.size, 0);
    instance.combatConfig.enabled = true;
    bot.entities = { 1: mob(1, 1) };
    tick();
    ready = true;
    instance.mobHunterTask = { active: true };
    tick();
    instance.mobHunterTask.active = false;
    instance.isBodyBusy = () => true;
    tick();
    instance.isBodyBusy = () => false;
    bot.entities[1].position.x = 10;
    tick();
    assert.deepEqual(waits, []);
    bot.entities[1].position.x = 1;
    bot.attack = () => new Promise(resolve => { release = resolve; });
    tick();
    await flush();
    assert.deepEqual(waits, [['转向', 3000], ['攻击', 3000]]);
    const stale = timers.values().next().value;
    instance.combatConfig.enabled = false;
    assert.equal(timers.size, 0);
    instance.combatConfig = { enabled: true };
    stale();
    release();
    await flush();
    assert.equal(waits.length, 2);
    assert.equal(instance.getCombatStats().attacks, 0);
    instance.cleanupHooks[0]();
    assert.equal(timers.size, 0);
});
