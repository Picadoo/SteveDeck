const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { Vec3 } = require('vec3');
const { createBlockSearch } = require('../src/utils/blockSearch');

const mineflayer = createRequire(require.resolve('mineflayer'));
const registry = mineflayer('prismarine-registry')('1.12.2');
const World = mineflayer('prismarine-world')(registry);
const Column = mineflayer('prismarine-chunk')(registry);
const inject = mineflayer('./lib/plugins/blocks');

function makeBot(position = new Vec3(-0.25, 66.5, 7.75)) {
    const bot = Object.assign(new EventEmitter(), {
        version: '1.12.2', registry, game: { minY: 0, height: 256 },
        _client: new EventEmitter(), entity: { position },
    });
    inject(bot, {});
    bot.world = new World(null).sync;
    return bot;
}

function setBlock(bot, x, y, z, type, metadata = 0) {
    const chunkX = Math.floor(x / 16);
    const chunkZ = Math.floor(z / 16);
    let column = bot.world.getColumn(chunkX, chunkZ);
    if (!column) {
        column = new Column();
        bot.world.setColumn(chunkX, chunkZ, column);
    }
    column.setBlockStateId(new Vec3(x & 15, y, z & 15), (type << 4) | metadata);
}

function strictRequest({ bot, options }) {
    const findBlocks = bot.findBlocks.bind(bot);
    bot.findBlocks = () => assert.fail('扫描器意外回退到 Mineflayer findBlocks');
    return { bot, options, findBlocks };
}

function checkedSearch(mode) {
    const search = createBlockSearch(mode);
    assert.equal(search.backend, mode, `无法使用 ${mode} 扫描器，实际后端为 ${search.backend}`);
    return ({ bot, options }) => search(bot, options);
}

function randomSource(seed) {
    return limit => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / 4294967296 * limit);
    };
}

function scene(kind, seed = 20261213) {
    const random = randomSource(seed);
    const bot = makeBot();
    const farm = kind === 'farm';
    const options = { matching: farm ? [59, 141, 142] : [56, 14], maxDistance: 32, count: farm ? 256 : 16 };
    for (let chunkX = -2; chunkX <= 1; chunkX++) {
        for (let chunkZ = -2; chunkZ <= 1; chunkZ++) {
            const column = new Column();
            for (let localX = 0; localX < 16; localX++) {
                for (let localZ = 0; localZ < 16; localZ++) {
                    const pos = new Vec3(localX, 64, localZ);
                    column.setBlockStateId(pos, (farm ? 60 : 1) << 4);
                    if (farm && random(10) < 8) {
                        column.setBlockStateId(pos.offset(0, 1, 0), (options.matching[random(3)] << 4) | random(8));
                    }
                }
            }
            if (kind === 'mine') {
                for (let index = 0; index < 3; index++) {
                    const pos = new Vec3(random(16), 64 + random(16), random(16));
                    column.setBlockStateId(pos, options.matching[random(2)] << 4);
                }
            }
            bot.world.setColumn(chunkX, chunkZ, column);
        }
    }
    return { bot, options };
}

module.exports = { makeBot, setBlock, strictRequest, checkedSearch, randomSource, scene, Column, Vec3 };
