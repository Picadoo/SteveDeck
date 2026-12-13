const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { monitorEventLoopDelay, PerformanceObserver } = require('node:perf_hooks');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { inflateRawSync } = require('node:zlib');
const { terrain } = require('./viewerPalette.cjs');

const previous = process.argv.includes('--previous');
if (previous) assert.ok(process.env.STEVEDECK_BASELINE, '请设置旧版引擎目录 STEVEDECK_BASELINE');
const root = previous ? process.env.STEVEDECK_BASELINE : resolve(__dirname, '..');
process.env.STEVEDECK_VIEWER_PACK = 'rust';
process.env.STEVEDECK_VIEWER_DEFLATE = previous ? 'node' : 'rust';
const packer = require(resolve(root, 'dist/viewer/chunkPacker'));
const { ViewerChunks } = require(resolve(root, 'dist/viewer/viewerChunks'));
assert.equal(packer.viewerPackBackend, 'rust');
assert.equal(packer.viewerDeflateBackend ?? 'node', process.env.STEVEDECK_VIEWER_DEFLATE);
const fixtures = [12, 24, 48, 96, 180].map(colors => terrain('1.20.1', colors));
const expected = fixtures.map(({ pack }) => inflateRawSync(pack(packer, true)).subarray(8));
const originalPack = packer.packChunkColumn;
let packMs = 0;
packer.packChunkColumn = (...args) => {
    const start = performance.now();
    const packet = originalPack(...args);
    packMs += performance.now() - start;
    return packet;
};
const radius = 2;
const perView = (radius * 2 + 1) ** 2;

async function burst(views) {
    let received = 0;
    let bytes = 0;
    let complete;
    const sessions = Array.from({ length: views }, (_, index) => {
        const packets = [];
        const fixture = fixtures[index % fixtures.length];
        const socket = {
            connected: true,
            conn: { readyState: 'open', writeBuffer: [], transport: { writable: true, socket: { bufferedAmount: 0 } } },
            emit(name, packet) {
                if (name !== 'viewer:chunk') return;
                packets.push(packet);
                bytes += packet.length;
                if (++received === views * perView) complete();
            },
        };
        const bot = { world: { getColumn: () => fixture.column } };
        return { stream: new ViewerChunks(socket, bot, fixture.visualMap), packets };
    });
    global.gc?.();
    await nextTurn();
    const delay = monitorEventLoopDelay({ resolution: 1 });
    let gcMs = 0;
    const observer = new PerformanceObserver(list => {
        for (const event of list.getEntries()) gcMs += event.duration;
    });
    observer.observe({ entryTypes: ['gc'] });
    delay.enable();
    packMs = 0;
    const start = performance.now();
    const cpu = process.cpuUsage();
    try {
        for (const center of [0, 6]) {
            received = 0;
            let timeout;
            try {
                await new Promise((done, reject) => {
                    complete = done;
                    timeout = setTimeout(() => reject(Error(`区块接收超时 ${received}/${views * perView}`)), 20000);
                    for (const { stream } of sessions) stream.sync(center, -center, radius);
                });
            } finally {
                clearTimeout(timeout);
            }
        }
        const elapsed = performance.now() - start;
        const usage = process.cpuUsage(cpu);
        await nextTurn();
        delay.disable();
        observer.disconnect();
        const rss = process.memoryUsage().rss;
        for (const [index, { packets }] of sessions.entries()) {
            const coords = new Set();
            assert.equal(packets.length, perView * 2);
            for (const [order, packet] of packets.entries()) {
                const raw = inflateRawSync(packet);
                const center = order < perView ? 0 : 6;
                const chunkX = raw.readInt32LE(0);
                const chunkZ = raw.readInt32LE(4);
                assert.ok(Math.abs(chunkX - center) <= radius && Math.abs(chunkZ + center) <= radius);
                coords.add(`${chunkX},${chunkZ}`);
                assert.deepEqual(raw.subarray(8), expected[index % fixtures.length]);
            }
            assert.equal(coords.size, perView * 2);
        }
        console.log(JSON.stringify({
            previous, views, columns: views * perView * 2, bytes,
            wallMs: Math.round(elapsed), packMs: +packMs.toFixed(2), cpuMs: (usage.user + usage.system) / 1000,
            loopP99Ms: +(delay.percentile(99) / 1e6).toFixed(3),
            rssMiB: +(rss / 1048576).toFixed(1), gcMs: +gcMs.toFixed(2),
        }));
    } finally {
        delay.disable();
        observer.disconnect();
        for (const { stream } of sessions) stream.pause();
    }
}

async function main() {
    for (let repeat = 0; repeat < 20; repeat++) {
        for (const { pack } of fixtures) pack(packer);
    }
    for (const views of [5, 10, 20]) await burst(views);
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
