const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { gzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const { createDragonDecoder } = require('../src/modules/dragoncore_codec');
const segments = require('../src/utils/chatSegments');
const rust = process.argv.includes('--rust');
if (rust) process.env.STEVEDECK_VIEWER_PACK = 'rust';
const { packChunkColumn, viewerPackBackend } = require('../dist/viewer/chunkPacker');
if (rust) assert.equal(viewerPackBackend, 'rust');
const { mixin } = require('../src/instance/events');

const profile = process.argv.includes('--profile');
function measure(name, repeats, run) {
    const samples = [];
    const reference = run();
    for (let round = 0; round < (profile ? 5 : 17); round++) {
        const start = performance.now();
        for (let repeat = 0; repeat < repeats; repeat++) assert.equal(run(), reference);
        const elapsed = performance.now() - start;
        if (round >= 2) samples.push(elapsed / repeats);
    }
    samples.sort((left, right) => left - right);
    console.log(name, reference, ...(profile ? [] : [samples[7].toFixed(4), 'ms']));
}

function fragment(body, last) {
    const header = Buffer.alloc(8);
    header.writeInt32BE(2);
    header.writeInt32BE(Number(last), 4);
    return gzipSync(Buffer.concat([header, body]));
}

const config = Buffer.alloc(512 * 1024, 65);
config.writeInt32BE(4);
config.write('demo', 4);
config.writeInt32BE(config.length - 12, 8);
const parts = Array.from({ length: 128 }, (_, index) => fragment(config.subarray(index * 4096, (index + 1) * 4096), false));
const end = fragment(Buffer.alloc(0), true);
const decode = createDragonDecoder();
measure('dragon-128', 4, () => {
    for (const part of parts) assert.equal(decode(part), null);
    const packet = decode(end);
    assert.equal(packet.config.name, 'demo');
    assert.equal(packet.config.text.length, config.length - 12);
    return createHash('sha256').update(packet.config.text).digest('hex').slice(0, 16);
});

const messages = Array.from({ length: 1000 }, (_, index) => ({
    text: '公告', color: 'gold',
    extra: Array.from({ length: 12 }, (_, order) => ({
        text: `第${order}段`, color: 'green',
        clickEvent: index % 20 === 0 && order === 11 ? { action: 'suggest_command', value: '/help' } : null,
    })),
}));
function original(node) {
    const out = [];
    segments.extractChatSegments(node, {}, out);
    return out.some(item => item.click || item.hover) ? out : null;
}
const interactive = segments.interactiveSegments ?? original;
for (const item of messages) assert.deepEqual(interactive(item), original(item));
measure('chat-1000', 15, () => {
    let count = 0;
    for (const item of messages) count += interactive(item)?.length || 0;
    return count;
});

const incoming = messages.map(json => ({ json, toMotd: () => '公告' }));
const bot = new EventEmitter();
let delivered = 0;
const instance = {
    bot, config: { settings: {} }, hasWatchers: () => true, msgBuffer: '',
    io: { to() { return this; }, emit(_, event) { delivered += event.segments.length; } },
};
mixin.setupEvents.call(instance);
measure('message-1000', 12, () => {
    delivered = 0;
    instance.msgBuffer = '';
    for (const packet of incoming) bot.emit('message', packet);
    clearTimeout(instance.msgTimeout);
    instance.msgTimeout = null;
    assert.equal(instance.msgBuffer.length, 950 * 3);
    return delivered;
});
instance._detachCoreEvents();

const chunkFactory = createRequire(require.resolve('mineflayer'))('prismarine-chunk');
const { Vec3 } = require('vec3');
for (const version of ['1.12.2', '1.20.1']) {
    const column = new (chunkFactory(version))();
    const origin = column.minY ?? 0;
    const position = new Vec3(0, origin, 0);
    for (let index = 0; index < 8 * 4096; index++) {
        position.x = index & 15;
        position.z = (index >> 4) & 15;
        position.y = origin + (index >> 8);
        const word = ((index >> 3) * 17 + (index >> 12)) % 5 === 0 ? 0x11001213 : 0x11111111;
        column.setBlockStateId(position, (word >>> ((index & 7) * 4)) & 15);
    }
    const visualMap = { stateToVisual: new Uint16Array([0, 1, 2, 3]), isOpaque: new Uint8Array([0, 1, 1, 0]) };
    const pack = input => packChunkColumn(2, -3, input, visualMap);
    const reference = () => pack({
        minY: column.minY, worldHeight: column.worldHeight, getBlockStateId: pos => column.getBlockStateId(pos),
    });
    assert.deepEqual(pack(column), reference());
    measure(`viewer-${version}`, 60, () => createHash('sha256').update(pack(column)).digest('hex').slice(0, 16));
    for (let index = 0; index < 8 * 4096; index++) {
        position.x = index & 15;
        position.z = (index >> 4) & 15;
        position.y = origin + (index >> 8);
        column.setBlockStateId(position, 1);
    }
    assert.deepEqual(pack(column), reference());
    measure(`uniform-${version}`, 60, () => createHash('sha256').update(pack(column)).digest('hex').slice(0, 16));
}
