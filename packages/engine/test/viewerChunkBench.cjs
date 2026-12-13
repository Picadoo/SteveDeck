const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { inflateRawSync } = require('node:zlib');
const { terrain } = require('./viewerPalette.cjs');

function load(mode, deflate, root = resolve(__dirname, '..')) {
    process.env.STEVEDECK_VIEWER_PACK = mode;
    process.env.STEVEDECK_VIEWER_DEFLATE = deflate;
    const entry = require.resolve(resolve(root, 'dist/viewer/chunkPacker'));
    delete require.cache[entry];
    const engine = require(entry);
    assert.equal(engine.viewerPackBackend, mode);
    assert.equal(engine.viewerDeflateBackend ?? 'node', deflate);
    return engine;
}

const engines = {
    js: load('js', 'node'),
    wide: load('rust', 'node'),
    rust: load('rust', 'rust'),
};
assert.equal(engines.rust.viewerWidePackBackend, 'rust');
if (process.env.STEVEDECK_BASELINE) engines.previous = load('rust', 'node', process.env.STEVEDECK_BASELINE);

function compare(version, colors, layered) {
    const { reader, pack } = terrain(version, colors, 8, layered);
    const raw = inflateRawSync(pack(engines.js, true));
    const cases = Object.entries(engines).map(([name, engine]) => ({ name, engine, samples: [] }));
    const loops = 16;
    for (let round = 0; round < 13; round++) {
        for (let index = 0; index < cases.length; index++) {
            const entry = cases[(round + index) % cases.length];
            const start = performance.now();
            let packet;
            for (let repeat = 0; repeat < loops; repeat++) packet = pack(entry.engine);
            const elapsed = performance.now() - start;
            if (round >= 2) entry.samples.push(elapsed / loops);
            assert.deepEqual(inflateRawSync(packet), raw);
            entry.bytes = packet.length;
        }
    }
    console.log(JSON.stringify({
        version, bits: reader.bitsPerValue, layered,
        results: cases.map(({ name, samples, bytes }) => ({
            name, ms: +samples.sort((left, right) => left - right)[5].toFixed(4), bytes,
        })),
    }));
}

for (const version of ['1.12.2', '1.20.1']) {
    for (const colors of [12, 24, 48, 96, 180]) compare(version, colors, false);
    compare(version, 12, true);
}
