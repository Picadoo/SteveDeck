const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { Vec3 } = require('vec3');
const chunkFactory = createRequire(require.resolve('mineflayer'))('prismarine-chunk');

function terrain(version, colors, sections = 8, layered = false) {
    const column = new (chunkFactory(version))();
    const minY = column.minY ?? 0;
    const position = new Vec3(0, minY, 0);
    let seed = 20261213;
    for (let index = 0; index < sections * 4096; index++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        position.x = index & 15;
        position.z = (index >> 4) & 15;
        position.y = minY + (index >> 8);
        const local = index & 4095;
        const state = local < colors ? local : layered ? (index >> 9) % colors : seed % 7 ? 1 : (seed >>> 8) % colors;
        column.setBlockStateId(position, state);
    }
    const data = column.sections[0].data;
    const reader = data.data instanceof Uint32Array ? data : data.data;
    assert.equal(reader.bitsPerValue, Math.ceil(Math.log2(colors)));
    const visualMap = {
        stateToVisual: Uint16Array.from({ length: 256 }, (_, index) => index),
        isOpaque: Uint8Array.from({ length: 256 }, (_, index) => Number(index % 5 !== 0)),
    };
    const reference = { minY, worldHeight: column.worldHeight, getBlockStateId: point => column.getBlockStateId(point) };
    const pack = (engine, slow = false) => engine.packChunkColumn(1, -2, slow ? reference : column, visualMap);
    return { column, visualMap, reader, pack };
}

module.exports = { terrain };
