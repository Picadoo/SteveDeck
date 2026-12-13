const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { deflateSync, unzipSync, gzipSync, gunzipSync } = require('node:zlib');
const { attachDragonCore } = require('../src/modules/dragoncore/runtime');

const mineflayer = createRequire(require.resolve('mineflayer'));
const protocol = createRequire(mineflayer.resolve('minecraft-protocol'));
const { createSerializer, createDeserializer } = protocol('./transforms/serializer');

function measure(name, run, expected) {
    const samples = [];
    for (let round = 0; round < 17; round++) {
        const start = performance.now();
        const actual = run();
        const elapsed = performance.now() - start;
        assert.equal(actual, expected);
        if (round >= 2) samples.push(elapsed);
    }
    samples.sort((left, right) => left - right);
    console.log(name, samples[7].toFixed(4), 'ms');
}

function protocolStages() {
    const options = { state: 'play', version: '1.12.2' };
    const writer = createSerializer({ ...options, isServer: true });
    const reader = createDeserializer(options);
    const message = JSON.stringify({ text: 'sample'.repeat(1024) });
    const bytes = writer.createPacketBuffer({ name: 'chat', params: { message, position: 0 } });
    const compressed = deflateSync(bytes);
    const inflate = () => unzipSync(compressed, { finishFlush: 2 });
    const parse = input => reader.proto.parsePacketBuffer('packet', input).data;
    assert.deepEqual(inflate(), bytes);
    assert.equal(parse(bytes).params.message, message);
    measure('unzip-1000', () => {
        let total = 0;
        for (let index = 0; index < 1000; index++) total += inflate().length;
        return total;
    }, bytes.length * 1000);
    measure('parse-1000', () => {
        let total = 0;
        for (let index = 0; index < 1000; index++) total += parse(bytes).params.message.length;
        return total;
    }, message.length * 1000);
}

function connection() {
    const client = new EventEmitter();
    const inst = { bot: { _client: client, entity: {} }, config: { username: 'offline' }, _worldEpoch: 0 };
    return { inst, client, core: attachDragonCore(inst, client) };
}

function vexReaders() {
    const { client, core } = connection();
    const payload = { packet_type: 'gui', packet_data: 'abcdefgh'.repeat(4096) };
    const data = gzipSync(JSON.stringify(payload));
    const original = (packet, observer) => JSON.parse(gunzipSync(packet.data, {
        maxOutputLength: observer ? 524288 : 262144,
    }).toString('utf8'));
    for (const [name, decode] of [['independent', original], ['shared', core.decodeVexPacket]]) {
        assert.deepEqual(decode({ channel: 'VexView', data }), payload);
        measure(`vex-${name}-200`, () => {
            let total = 0;
            for (let index = 0; index < 200; index++) {
                const packet = { channel: 'VexView', data };
                total += decode(packet, true).packet_data.length;
                total += decode(packet, false).packet_data.length;
            }
            return total;
        }, payload.packet_data.length * 400);
    }
    client.emit('end');
}

function worldChanges() {
    const bots = Array.from({ length: 8 }, connection);
    const fragment = Buffer.alloc(512 * 1024 + 8);
    fragment.writeInt32BE(2);
    const data = gzipSync(fragment);
    function buffers() {
        global.gc();
        global.gc();
        return process.memoryUsage().arrayBuffers;
    }
    const initial = buffers();
    let pending;
    for (let round = 0; round < 100; round++) {
        for (const { client } of bots) client.emit('custom_payload', { channel: 'dragoncore:main', data });
        if (!round) pending = buffers() - initial;
        for (const { inst, core } of bots) {
            inst._worldEpoch++;
            core.checkWorld();
        }
    }
    const afterReset = buffers() - initial;
    for (const { client, core } of bots) {
        assert.equal(core.state.errors, 0);
        assert.equal(client.listenerCount('custom_payload'), 1);
        client.emit('end');
        assert.equal(client.listenerCount('custom_payload'), 0);
        assert.equal(client.listenerCount('end'), 0);
    }
    console.log('arrayBuffers-bytes', { pending, afterReset, afterClose: buffers() - initial });
}

protocolStages();
vexReaders();
if (global.gc) worldChanges();
