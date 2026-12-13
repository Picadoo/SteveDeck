const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { endianness } = require('node:os');
const Module = require('node:module');
const { inflateRawSync } = require('node:zlib');
const { Vec3 } = require('vec3');
const { terrain } = require('./viewerPalette.cjs');
const chunkFactory = Module.createRequire(require.resolve('mineflayer'))('prismarine-chunk');
const nativePath = join(__dirname, '../native/block-scan', `${process.platform}-${process.arch}.node`);
const nativeOnly = { skip: !existsSync(nativePath) || endianness() !== 'LE' };

function load(mode, addon, deflate = 'rust') {
    const filename = require.resolve('../dist/viewer/chunkPacker');
    const original = require.cache[filename];
    const before = process.env.STEVEDECK_VIEWER_PACK;
    const beforeDeflate = process.env.STEVEDECK_VIEWER_DEFLATE;
    const loader = Module._load;
    try {
        process.env.STEVEDECK_VIEWER_PACK = mode;
        process.env.STEVEDECK_VIEWER_DEFLATE = deflate;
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
        if (beforeDeflate === undefined) delete process.env.STEVEDECK_VIEWER_DEFLATE;
        else process.env.STEVEDECK_VIEWER_DEFLATE = beforeDeflate;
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

test('旧模块、禁用原生压缩、异常和无效长度均保留 Node 压缩结果', () => {
    const { pack } = terrain('1.20.1', 24, 1);
    const expected = pack(load('js'), true);
    const legacy = load('rust', { packSection() {} });
    assert.equal(legacy.viewerDeflateBackend, 'node');
    assert.equal(legacy.viewerWidePackBackend, 'js');
    assert.deepEqual(pack(legacy), expected);
    let calls = 0;
    const disabled = load('rust', { deflateRaw() { calls++; } }, 'node');
    assert.equal(disabled.viewerDeflateBackend, 'node');
    assert.deepEqual(pack(disabled), expected);
    assert.equal(calls, 0);
    for (const operation of [
        () => undefined, () => { throw Error('模拟失败'); }, buffer => buffer.slice(0),
        buffer => { new Uint32Array(buffer)[0] = 99999; return buffer; },
        buffer => { new Uint32Array(buffer)[1] = 0xffffffff; return buffer; },
        buffer => { new Uint32Array(buffer).set([0, 1]); return buffer; },
    ]) {
        const engine = load('rust', { packWideSection: operation, deflateRaw: operation });
        assert.deepEqual(pack(engine), expected);
    }
});

test('5～8 位跨字与对齐调色板、透明边界、重复映射和原地修改均匹配逐格读取', nativeOnly, () => {
    const native = require(nativePath);
    const js = load('js');
    const layouts = new Set();
    let calls = 0;
    const engine = load('rust', { packWideSection(buffer) {
        const tag = new Uint32Array(buffer)[0];
        const result = native.packWideSection(buffer);
        if (result !== buffer) return;
        layouts.add(tag);
        calls++;
        return result;
    } });
    assert.equal(engine.viewerWidePackBackend, 'rust');
    for (const version of ['1.12.2', '1.16.5', '1.20.1', '1.21.4']) {
        for (const colors of [17, 32, 33, 64, 65, 128, 129, 256]) {
            const { pack, reader, visualMap } = terrain(version, colors, 1);
            const before = calls;
            const original = reader.data.slice();
            assert.deepEqual(pack(engine), pack(js, true));
            assert.deepEqual(reader.data, original);
            for (const count of [2, 4, 16, 23, 256]) {
                visualMap.isOpaque = new Uint8Array(65536);
                for (let index = 0; index < colors; index++) {
                    const visual = (index % count) * 257;
                    visualMap.stateToVisual[index] = visual;
                    visualMap.isOpaque[visual] = Number(visual !== 0 && visual % 3 !== 0);
                }
                reader.set(4095, colors - 1);
                reader.set(2047, colors - 2);
                assert.deepEqual(pack(engine), pack(js, true));
            }
            assert.equal(calls - before, 6);
            reader.get = () => 1;
            assert.deepEqual(pack(engine), pack(js, true));
            delete reader.get;
            assert.equal(calls - before, 6);
        }
    }
    for (const width of [5, 6, 7, 8]) {
        assert.ok(layouts.has(width));
        assert.ok(layouts.has(width | (Math.floor(64 / width) << 8)));
    }
});

test('Rust 压缩与网页解码器逐字节互通，大区块与交替发送互不覆盖', nativeOnly, context => {
    require('tsx/cjs');
    const { inflateRaw } = require('../../ui/src/features/viewer/inflate.ts');
    const native = require(nativePath);
    const js = load('js');
    const nodeCompress = context.mock.method(require('node:zlib'), 'deflateRawSync');
    let calls = 0;
    const engine = load('rust', { ...native, deflateRaw(buffer) {
        calls++;
        return native.deflateRaw(buffer);
    } });
    assert.equal(engine.viewerDeflateBackend, 'rust');
    const saved = [];
    for (const [version, colors, sections] of [
        ['1.12.2', 12, 8], ['1.20.1', 24, 8], ['1.20.1', 256, 24], ['1.12.2', 96, 1],
    ]) {
        const { pack } = terrain(version, colors, sections);
        const expected = inflateRawSync(pack(js, true));
        if (sections === 24) assert.ok(expected.length > 65536);
        saved.push([pack(engine), expected]);
    }
    const empty = { worldHeight: 0 };
    const map = { isOpaque: new Uint8Array(1) };
    saved.push([engine.packChunkColumn(-3, 7, empty, map), inflateRawSync(js.packChunkColumn(-3, 7, empty, map))]);
    assert.equal(calls, saved.length);
    assert.equal(nodeCompress.mock.callCount(), saved.length);
    for (const [packet, expected] of saved) {
        assert.deepEqual(inflateRawSync(packet), expected);
        assert.deepEqual(Buffer.from(inflateRaw(packet)), expected);
    }
});

test('超出原生上限的区块回退到完整 Node 数据，不截断', () => {
    let calls = 0;
    const engine = load('rust', { deflateRaw() { calls++; } });
    const column = { worldHeight: 16 * 33, getBlockStateId: pos => ((pos.y & 15) << 8) | (pos.z << 4) | pos.x };
    const map = { stateToVisual: Uint16Array.from({ length: 4096 }, (_, index) => index), isOpaque: new Uint8Array(4096) };
    const result = engine.packChunkColumn(1, 2, column, map);
    assert.equal(calls, 0);
    assert.ok(inflateRawSync(result).length > 512 * 1024);
    assert.deepEqual(result, load('js').packChunkColumn(1, 2, column, map));
});

test('新增原生入口拒绝共享、分离、短缓冲区和无效布局', nativeOnly, () => {
    const { packWideSection, deflateRaw } = require(nativePath);
    const packet = new Uint32Array(1 + 256 + 1024);
    packet[0] = 5 | (13 << 8);
    const detached = new ArrayBuffer(packet.byteLength);
    structuredClone(detached, { transfer: [detached] });
    const before = packet.slice();
    for (const operation of [packWideSection, deflateRaw]) {
        for (const args of [[], [null], [packet], [detached], [new ArrayBuffer(7)], [packet.buffer, packet.buffer],
            [new SharedArrayBuffer(packet.byteLength)], [packet.buffer]]) {
            assert.equal(operation(...args), undefined);
        }
    }
    assert.deepEqual(packet, before);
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
