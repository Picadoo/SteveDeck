const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { endianness } = require('node:os');
const Module = require('node:module');
const { Vec3 } = require('vec3');
const chunkFactory = Module.createRequire(require.resolve('mineflayer'))('prismarine-chunk');
const nativePath = join(__dirname, '../native/block-scan', `${process.platform}-${process.arch}.node`);
const nativeOnly = { skip: !existsSync(nativePath) || endianness() !== 'LE' };

function load(mode, addon) {
    const filename = require.resolve('../dist/viewer/chunkPacker');
    const original = require.cache[filename];
    const before = process.env.STEVEDECK_VIEWER_PACK;
    const loader = Module._load;
    try {
        process.env.STEVEDECK_VIEWER_PACK = mode;
        delete require.cache[filename];
        Module._load = function (request, ...args) {
            if (request.startsWith('../../native/block-scan/')) {
                if (!addon) throw Error('模拟模块缺失');
                return addon;
            }
            return loader.call(this, request, ...args);
        };
        return require(filename);
    } finally {
        Module._load = loader;
        if (before === undefined) delete process.env.STEVEDECK_VIEWER_PACK;
        else process.env.STEVEDECK_VIEWER_PACK = before;
        if (original) require.cache[filename] = original;
        else delete require.cache[filename];
    }
}

function fixture(version) {
    const column = new (chunkFactory(version))();
    const origin = column.minY ?? 0;
    for (let index = 0; index < 16; index++) column.setBlockStateId(new Vec3(index, origin, 0), index);
    const section = column.sections[0];
    const reader = section.data.data instanceof Uint32Array ? section.data : section.data.data;
    const visualMap = {
        stateToVisual: Uint16Array.from({ length: 16 }, (_, index) => index),
        isOpaque: new Uint8Array(65536),
    };
    const pack = (packer, reference = false) => packer.packChunkColumn(-1, 2, reference ? {
        minY: origin, worldHeight: 16, getBlockStateId: pos => column.getBlockStateId(pos),
    } : column, visualMap);
    return { reader, visualMap, pack };
}

test('视角原生模块缺失、未启用、旧版及原生异常都回退到等价的 JS 输出', () => {
    const { pack } = fixture('1.20.1');
    const baseline = load('js');
    const expected = pack(baseline, true);
    for (const packer of [load('rust'), load('rust', {}), load('js', { packSection() { throw Error(); } })]) {
        assert.equal(packer.viewerPackBackend, 'js');
        assert.deepEqual(pack(packer), expected);
    }
    for (const packSection of [
        () => undefined, () => { throw Error('模拟错误'); },
        buffer => buffer.slice(0),
        buffer => { new Uint32Array(buffer)[0] = 17; return buffer; },
        buffer => { new Uint32Array(buffer).set([1, 65536]); return buffer; },
    ]) {
        assert.deepEqual(pack(load('rust', { packSection })), expected);
    }
});

test('Rust 视角只接收独占定长缓冲区，拒绝错误格式且不改写', nativeOnly, () => {
    const { packSection } = require(nativePath);
    const packet = new Uint32Array(1 + 16 + 512);
    packet[0] = 4;
    for (const args of [[], [packet], [packet.buffer, packet.buffer], [null], [new SharedArrayBuffer(packet.byteLength)],
        [new ArrayBuffer(packet.byteLength + 4)], [new ArrayBuffer(packet.byteLength - 4)]]) {
        assert.equal(packSection(...args), undefined);
    }
    packet[2] = 0x20000;
    const before = packet.slice();
    assert.equal(packSection(packet.buffer), undefined);
    assert.deepEqual(packet, before);
});

test('Rust 视角与逐格参考逐字节一致，覆盖旧版和新版、重复映射、透明边界和原地编辑', nativeOnly, () => {
    const native = require(nativePath);
    let calls = 0;
    const rust = load('rust', { packSection(buffer) {
        calls++;
        return native.packSection(buffer);
    } });
    const js = load('js');
    assert.equal(rust.viewerPackBackend, 'rust');
    let seed = 20261213;
    for (const version of ['1.12.2', '1.16.5', '1.20.1', '1.21.4']) {
        const { reader, visualMap, pack } = fixture(version);
        const before = calls;
        for (let round = 0; round < 48; round++) {
            const colors = 1 + (round % 16);
            for (let index = 0; index < 16; index++) {
                const visual = (index % colors) * 4369;
                visualMap.stateToVisual[index] = visual;
                visualMap.isOpaque[visual] = Number(visual !== 0 && (round < 16 || round >= 32 && index % 2));
            }
            for (let index = 0; index < reader.data.length; index++) {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                reader.data[index] = round < 16 && index < 340 ? 0xffffffff : seed;
            }
            const original = reader.data.slice();
            const expected = pack(js, true);
            assert.deepEqual(pack(js), expected);
            assert.deepEqual(pack(rust), expected);
            assert.deepEqual(reader.data, original);
        }
        assert.equal(calls - before, 45);
        reader.data.fill(0xffffffff);
        assert.deepEqual(pack(rust), pack(js, true));
        reader.data.fill(0);
        assert.deepEqual(pack(rust), pack(js, true));
        assert.equal(calls - before, 45);
    }
});
