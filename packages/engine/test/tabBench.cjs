const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { performance } = require('node:perf_hooks');
const { attachPlayerLookup } = require('../src/utils/perfPolicy');

const mineflayer = createRequire(require.resolve('mineflayer'));
const registry = mineflayer('prismarine-registry')('1.12.2');
const inject = mineflayer('./lib/plugins/entities');

function benchmark(count) {
    const client = new EventEmitter();
    const bot = Object.assign(new EventEmitter(), {
        version: '1.12.2', registry, supportFeature: registry.supportFeature, _client: client, entity: {},
    });
    inject(bot);
    const data = Array.from({ length: count }, (_, index) => ({
        name: `User${index}`, uuid: `uuid-${index}`, ping: 0,
    }));
    client.emit('player_info', { action: 'add_player', data });
    const original = bot._playerFromUUID;
    const inst = { bot, cleanupHooks: [] };
    attachPlayerLookup(inst);
    const indexed = bot._playerFromUUID;
    assert.notEqual(original, indexed);
    const times = { original: [], indexed: [] };
    const variants = { original, indexed };
    const order = Object.keys(variants);
    const packet = { action: 'update_latency', data };
    let iteration = 0;
    for (let round = 0; round < 20; round++) {
        for (const name of order) {
            bot._playerFromUUID = variants[name];
            iteration++;
            for (const item of data) item.ping = iteration;
            const start = performance.now();
            client.emit('player_info', packet);
            const elapsed = performance.now() - start;
            if (round >= 5) times[name].push(elapsed);
            for (const item of data) assert.equal(bot.players[item.name].ping, iteration);
        }
        order.reverse();
    }
    for (const [name, samples] of Object.entries(times)) {
        samples.sort((left, right) => left - right);
        console.log(count, name, 'median', samples[7].toFixed(4), 'ms');
    }
    inst.cleanupHooks[0]();
}

for (const count of [32, 128, 500]) benchmark(count);
