const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { createBlockSearch } = require('../src/utils/blockSearch');
const { makeBot, setBlock, strictRequest, checkedSearch, scene, Column, Vec3 } = require('./blockScanFixture.cjs');

const nativePath = path.join(__dirname, '../native/block-scan', `${process.platform}-${process.arch}.node`);
const hasNative = existsSync(nativePath);
const nativeOnly = { skip: hasNative ? false : '本机没有可选的 Rust 扫描模块' };
const modes = hasNative ? ['js', 'rust'] : ['js'];
const scanners = modes.map(mode => [mode, checkedSearch(mode)]);

function compare(request) {
    const expected = request.findBlocks(request.options);
    for (const [mode, search] of scanners) {
        assert.deepEqual(search(request), expected, `${mode} 返回的 Vec3 或顺序与 Mineflayer 不一致`);
    }
    return expected;
}

function requestAt(position, blocks, overrides = {}) {
    const bot = makeBot(new Vec3(...position));
    for (const block of blocks) setBlock(bot, ...block);
    return strictRequest({ bot, options: { matching: [56], maxDistance: 16, count: 16, ...overrides } });
}

test('负坐标向下取整，等距按段访问顺序和段内 x/y/z 顺序截断', () => {
    const positions = [
        [-2, 64, -1], [-1, 64, -2], [-1, 65, -1],
        [-1, 63, -1], [-1, 64, 0], [0, 64, -1],
    ];
    const blocks = positions.map(coords => [...coords, 56]).reverse();
    const request = requestAt([-0.25, 64.75, -0.01], blocks, { matching: [56, 56], maxDistance: 1 });
    for (const count of [16, 5, 2, 1]) {
        request.options.count = count;
        assert.deepEqual(compare(request), positions.slice(0, count).map(coords => new Vec3(...coords)));
    }
});

test('起始段已满足 count 时遵循 Mineflayer 提前停止，即使邻段有更近的方块', () => {
    const request = requestAt([-0.1, 64, 8], [[-5, 64, 8, 56], [0, 64, 8, 56]], { count: 1 });
    assert.deepEqual(compare(request), [new Vec3(-5, 64, 8)]);
    request.options.count = 2;
    assert.deepEqual(compare(request), [new Vec3(0, 64, 8), new Vec3(-5, 64, 8)]);
});

test('世界上下界、缺失区块、256 个匹配类型、半径 63 的球面和球外一格', () => {
    const matching = Array.from({ length: 256 }, (_, index) => index + 1);
    for (const height of [0, 255]) {
        const request = requestAt([-16.1, height + 0.5, -16], [
            [-17, height, -16, 56], [46, height, -16, 256], [46, height, -15, 56],
            [-64, height, -16, 56], [-81, height, -16, 56],
        ], { matching, maxDistance: 63, count: 512 });
        assert.deepEqual(compare(request), [
            new Vec3(-17, height, -16), new Vec3(-64, height, -16), new Vec3(46, height, -16),
        ]);
    }
});

test('跨段保留前 511 项后读入 4096 个候选，按距离和同距顺序取前 512 项', () => {
    const request = requestAt([15, 65, 8], [], { maxDistance: 32, count: 512 });
    for (const [chunkX, size] of [[0, 511], [1, 4096]]) {
        const column = new Column();
        for (let index = 0; index < size; index++) {
            column.setBlockStateId(new Vec3(index & 15, 64 + (index >> 8), (index >> 4) & 15), 56 << 4);
        }
        request.bot.world.setColumn(chunkX, 0, column);
    }
    const results = compare(request);
    assert.equal(results.length, 512);
    assert.ok(results.some(pos => pos.x < 16) && results.some(pos => pos.x >= 16));
});

for (let bits = 4; bits <= 16; bits++) {
    test(`${bits} 位${bits <= 8 ? '局部调色板' : '全局数组'}按类型匹配不同 metadata，与相邻调色板合并排序`, () => {
        const column = new Column();
        const global = bits > 8;
        if (global) column.maxBitsPerBlock = bits;
        const fillers = global ? 255 : (1 << (bits - 1)) - 1;
        for (let index = 0; index < fillers; index++) {
            column.setBlockStateId(new Vec3(index & 15, 66, index >> 4), 16 + index);
        }
        const type = global ? (1 << (bits - 4)) - 1 : 59;
        const split = new Vec3(Math.floor(32 / bits), 64, 0);
        const first = new Vec3(0, 64, 0);
        const last = new Vec3(15, 79, 15);
        column.setBlockStateId(split, (type << 4) | 7);
        column.setBlockStateId(first, type << 4);
        column.setBlockStateId(last, (type << 4) | 3);
        const section = column.sections[4];
        assert.equal(section.data.bitsPerValue, bits);
        assert.equal(section.palette === null, global);
        const request = requestAt([0, 64, 0], [[-1, 64, 0, 56]], { matching: [type, 56], maxDistance: 32 });
        request.bot.world.setColumn(0, 0, column);
        assert.deepEqual(compare(request), [first, new Vec3(-1, 64, 0), split, last]);
        request.options.matching = [57];
        assert.deepEqual(compare(request), []);
    });
}

test('多账号交替复用同一后端，重复挖矿、农场和无命中请求不串结果', () => {
    const requests = ['mine', 'farm', 'absent', 'mine'].map((kind, index) =>
        strictRequest(scene(kind, 20261213 + index)));
    const expected = requests.map(request => request.findBlocks(request.options));
    assert.deepEqual(expected.map(results => results.length), [16, 256, 0, 16]);
    assert.notDeepEqual(expected[0], expected[3]);
    for (const [mode, search] of scanners) {
        const first = search(requests[0]);
        for (let round = 0; round < 3; round++) {
            for (const index of [1, 3, 2, 0]) {
                assert.deepEqual(search(requests[index]), expected[index], `${mode} 第 ${round} 轮账号 ${index}`);
            }
        }
        assert.deepEqual(first, expected[0]);
    }
});

test('复用请求时方块原地变更、坐标移动、区块卸载和重载立即生效', () => {
    const request = requestAt([0, 64, 0], [[0, 64, 0, 56], [2, 64, 0, 14]], { maxDistance: 1 });
    const { bot, options } = request;
    assert.deepEqual(compare(request), [new Vec3(0, 64, 0)]);
    setBlock(bot, 0, 64, 0, 0);
    assert.deepEqual(compare(request), []);
    bot.entity.position.x = 2;
    options.matching[0] = 14;
    assert.deepEqual(compare(request), [new Vec3(2, 64, 0)]);
    bot.world.unloadColumn(0, 0);
    assert.deepEqual(compare(request), []);
    setBlock(bot, 3, 64, 0, 14);
    assert.deepEqual(compare(request), [new Vec3(3, 64, 0)]);
});

function expectFallback(search, bot, options) {
    const sentinel = [new Vec3(123, 45, 67)];
    let calls = 0;
    const probe = Object.create(bot);
    probe.findBlocks = function (received) {
        assert.equal(this, probe);
        assert.equal(received, options);
        calls++;
        return sentinel;
    };
    assert.equal(search(probe, options), sentinel);
    assert.equal(calls, 1);
}

test('默认及未知后端保留 Mineflayer，基准拒绝后端选错和预热后的单次回退', () => {
    const { bot, options } = requestAt([0, 64, 0], [[0, 64, 0, 56]]);
    for (const mode of [undefined, 'mineflayer', 'unknown']) {
        const search = createBlockSearch(mode);
        assert.equal(search.backend, 'mineflayer');
        expectFallback(search, bot, options);
    }
    assert.throws(() => checkedSearch('unknown'), /实际后端为 mineflayer/);
    for (const [, search] of scanners) {
        assert.deepEqual(search({ bot, options }), [new Vec3(0, 64, 0)]);
        assert.throws(() => search({ bot, options: { ...options, count: 513 } }), /意外回退/);
    }
});

test('不支持的版本、世界布局和查询参数只回退一次，原样传递选项与返回值', () => {
    const { bot, options } = requestAt([0, 64, 0], [[0, 64, 0, 56]]);
    const invalidOptions = [
        { point: new Vec3(0, 64, 0) }, { useExtraInfo: true }, { useExtraInfo: () => true },
        ...[56, () => true, [], [0], [-1], [4096], [1.5], [56, '14'], Array(257).fill(56)].map(matching => ({ matching })),
        ...[undefined, 0, 1.5, 513].map(count => ({ count })),
        ...[undefined, 0, 1.5, 64].map(maxDistance => ({ maxDistance })),
    ];
    const invalidBots = [
        { version: '1.20.4' }, { game: { minY: -64, height: 256 } }, { game: { minY: 0, height: 128 } },
        { entity: null }, { entity: { position: new Vec3(Infinity, 64, 0) } }, { world: {} },
        { world: { getColumn: () => ({ sections: {} }) } },
        { world: { getColumn() { throw new Error('区块读取失败'); } } },
    ];
    for (const mode of modes) {
        const search = createBlockSearch(mode);
        for (const patch of invalidOptions) expectFallback(search, bot, { ...options, ...patch });
        for (const patch of invalidBots) expectFallback(search, { ...bot, ...patch }, options);
    }
});

test('已命中后遇到无法解码的段，丢弃部分结果并恢复下一次扫描', () => {
    const { bot, options, findBlocks } = requestAt([0, 64, 0], [[0, 64, 0, 56], [-1, 64, 0, 56]]);
    const column = bot.world.getColumn(-1, 0);
    const original = column.sections[4];
    const { data } = original;
    const patches = [
        { getBlock: null }, { data: null }, { data: { ...data, capacity: 4095 } },
        { data: { ...data, data: data.data.subarray(1) } }, { data: { ...data, bitsPerValue: 17 } },
        { palette: [] }, { palette: Array(17).fill(0) }, { palette: [0, -1] },
        { palette: [0, 65536] }, { palette: [0, 1.5] },
    ];
    for (const mode of modes) {
        const search = createBlockSearch(mode);
        for (const patch of patches) {
            column.sections[4] = Object.assign(Object.create(original), patch);
            expectFallback(search, bot, options);
        }
        column.sections[4] = original;
        assert.deepEqual(search(bot, options), findBlocks(options));
    }
});

function replaceNative(context, replacement) {
    const binding = require.cache[require.resolve(nativePath)];
    const original = binding.exports;
    binding.exports = replacement;
    context.after(() => { binding.exports = original; });
}

test('Rust 模块不可用时业务可以降级到 JS，基准必须报错', context => {
    if (hasNative) replaceNative(context, {});
    const search = createBlockSearch('rust');
    assert.equal(search.backend, 'js');
    const { bot, options, findBlocks } = requestAt([0, 64, 0], [[1, 64, 0, 56]]);
    assert.deepEqual(search(bot, options), findBlocks(options));
    assert.throws(() => checkedSearch('rust'), /实际后端为 js/);
});

test('原生拒绝、返回其他缓冲区、抛错或报告超额命中时仅本次回退', nativeOnly, context => {
    const native = require(nativePath);
    let calls = 0;
    replaceNative(context, buffer => {
        calls++;
        if (calls === 1) return undefined;
        if (calls === 2) return buffer.slice(0);
        if (calls === 3) throw new Error('模拟原生异常');
        if (calls === 4) {
            const packet = new Uint32Array(buffer);
            packet[7] = packet[6] + 1;
            return buffer;
        }
        return native(buffer);
    });
    const search = createBlockSearch('rust');
    assert.equal(search.backend, 'rust');
    const { bot, options, findBlocks } = requestAt([0, 64, 0], [[1, 64, 0, 56]]);
    for (let attempt = 0; attempt < 4; attempt++) expectFallback(search, bot, options);
    assert.deepEqual(search(bot, options), findBlocks(options));
    assert.equal(calls, 5);
});

function nativePacket() {
    const packet = new Uint32Array(9 + 4096 + 2048 + 1 + 4096 + 512);
    packet.set([4, 0, 0, 0, 256, 0, 1, 0, 0]);
    packet[9] = 1;
    return packet;
}

test('原生入口只接受一个长度正确的普通 ArrayBuffer，成功时原地写回', nativeOnly, () => {
    const native = require(nativePath);
    const packet = nativePacket();
    const bytes = packet.byteLength;
    const oversized = new ArrayBuffer(bytes + 1);
    new Uint32Array(oversized, 0, packet.length).set(packet);
    const shared = new SharedArrayBuffer(bytes);
    new Uint32Array(shared).set(packet);
    const detached = packet.buffer.slice(0);
    structuredClone(detached, { transfer: [detached] });
    const invalid = [
        [], [null], [undefined], [{}], [packet], [new DataView(packet.buffer)], [Buffer.from(packet.buffer)],
        [shared], [detached], [packet.buffer.slice(0, bytes - 1)], [oversized], [packet.buffer, packet.buffer],
    ];
    for (const args of invalid) assert.equal(native(...args), undefined);
    assert.deepEqual(packet, nativePacket());
    assert.equal(native(packet.buffer), packet.buffer);
    assert.equal(packet[7], 1);
});

test('原生拒绝非法位宽、坐标、半径、段序号、容量或位移，不改写输入', nativeOnly, () => {
    const native = require(nativePath);
    for (const [field, value, shift = 0] of [
        [0, 3], [0, 9], [0, 17, 4], [0, 32], [1, -129], [2, 129], [3, -129],
        [4, 4096], [5, 256], [6, 0], [6, 513], [7, 2], [8, 1], [8, 32],
    ]) {
        const packet = nativePacket();
        packet[8] = shift;
        packet[field] = value;
        const before = packet.slice();
        assert.equal(native(packet.buffer), undefined, `packet[${field}] = ${value}`);
        assert.deepEqual(packet, before);
    }
});
