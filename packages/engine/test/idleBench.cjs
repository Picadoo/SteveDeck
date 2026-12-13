const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { performance } = require('node:perf_hooks');
const Module = require('node:module');
const { resolve } = require('node:path');
const engine = Module.createRequire(resolve(process.env.STEVEDECK_BASELINE || resolve(__dirname, '..'), 'package.json'));
const { attachPacketFilter } = engine('./src/utils/packetFilter');
const { mixin: status } = engine('./src/instance/status');
const attachCombat = engine('./src/modules/combat');

const clients = 8;
const adapter = { getServerAdapter: () => null };
const load = Module._load;
Module._load = function (request, ...args) {
    if (request === '../adapters') return adapter;
    return load.call(this, request, ...args);
};

function scenario(index, dense, highIds) {
    const client = new EventEmitter();
    const self = { id: 0, position: {
        x: 0, y: 64, z: 0,
        distanceTo(point) { return Math.sqrt(point.x ** 2 + point.z ** 2); },
    } };
    const bot = Object.assign(new EventEmitter(), {
        entity: self, _client: client, entities: { 0: self }, health: 20, food: 20, version: '1.12.2',
    });
    let seed = 20261213 + index;
    function coordinate() {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed / 4294967296 - 0.5) * (dense ? 8 : 96);
    }
    for (let ordinal = 1; ordinal <= 384; ordinal++) {
        const id = highIds ? 900001 + 47 * ordinal : ordinal;
        const type = ordinal % 5 === 0 ? 'player' : 'mob';
        const name = ordinal % 6 === 0 ? 'armor_stand' : type;
        const position = { x: coordinate(), y: 64, z: coordinate(), offset() { return this; } };
        bot.entities[id] = { id, name, type, position, health: 20 };
    }
    let checksum = 0;
    bot.lookAt = position => { checksum += Math.floor(position.x * 1000); };
    bot.attack = target => { checksum += target.id; };
    const instance = {
        ...status, bot, config: { settings: { lite: index % 2 === 1 } }, savedLocations: [],
        io: { hasClients: () => false }, combatConfig: { enabled: true, maxTargets: 2 },
        uiLog(message) { throw new Error(message); },
    };
    const original = global.setInterval;
    let tick;
    try {
        global.setInterval = callback => { tick = callback; };
        attachCombat(instance);
    } finally {
        global.setInterval = original;
    }
    attachPacketFilter(instance);
    client.on('packet', () => { instance._lastServerPacketAt = Date.now(); });
    client.on('rel_entity_move', packet => { checksum += packet.entityId; });
    return { client, tick, instance, checksum: () => checksum };
}

function packets(group, rounds) {
    const data = { entityId: 42 };
    const metadata = { name: 'rel_entity_move' };
    const buffer = Buffer.alloc(16);
    for (let round = 0; round < rounds; round++) {
        for (const { client, instance } of group) {
            if (round % 1000 === 0) instance.updateStatus();
            client.emit('packet', data, metadata, buffer, buffer);
            client.emit(metadata.name, data, metadata);
            client.emit(`raw.${metadata.name}`, buffer, metadata);
            client.emit('raw', buffer, metadata);
        }
    }
}

async function combat(group, rounds) {
    for (let round = 0; round < rounds; round++) {
        for (const { tick } of group) tick();
        await new Promise(resolve => setImmediate(resolve));
    }
}

async function measure(name, run, dense, rounds, highIds = false) {
    const group = Array.from({ length: clients }, (_, index) => scenario(index, dense, highIds));
    await run(group, 20);
    const checksum = () => group.reduce((sum, item) => sum + item.checksum(), 0);
    const samples = [];
    let expected;
    const profiling = process.argv.includes('--profile');
    for (let sample = 0; sample < (profiling ? 6 : 15); sample++) {
        const before = checksum();
        const start = performance.now();
        await run(group, rounds);
        samples.push(performance.now() - start);
        expected ??= checksum() - before;
        assert.equal(checksum() - before, expected);
    }
    for (const { instance } of group) for (const cleanup of instance.cleanupHooks) cleanup();
    samples.sort((left, right) => left - right);
    console.log(name, clients * rounds, expected, ...(profiling ? [] : [samples[7].toFixed(3), 'ms']));
}

async function main() {
    await measure('packets', packets, false, 20000);
    await measure('combat-sparse', combat, false, 200);
    await measure('combat-dense', combat, true, 200);
    if (process.argv.includes('--high-ids')) await measure('combat-high-ids', combat, true, 200, true);
}

main().finally(() => { Module._load = load; }).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
