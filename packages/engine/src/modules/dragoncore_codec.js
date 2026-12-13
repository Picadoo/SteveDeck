const { gunzipSync } = require('zlib');
const MAX = 4 * 1024 * 1024;
const FRAGMENT_TTL = 30001;
const PREVIEW_LENGTH = 2000;
function preview(body, start = 0, end = body.length) {
    return body.toString('utf8', start, Math.min(end, start + 4 * PREVIEW_LENGTH)).slice(0, PREVIEW_LENGTH);
}
function createDragonDecoder() {
    const fragments = new Map();
    let pendingBytes = 0;
    let capacity = 0;
    let timer;
    let expiresAt = Infinity;
    const cancelExpiry = () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
        expiresAt = Infinity;
    };
    const discard = (opcode, entry) => {
        pendingBytes -= entry.length;
        capacity -= entry.buffer.length;
        fragments.delete(opcode);
        if (!fragments.size) cancelExpiry();
    };
    const schedule = (deadline, now) => {
        expiresAt = deadline;
        timer = setTimeout(expire, Math.min(FRAGMENT_TTL, deadline - now));
        timer.unref?.();
    };
    function expire() {
        cancelExpiry();
        const now = Date.now();
        let next = Infinity;
        for (const [opcode, entry] of fragments) {
            if (now >= entry.deadline) discard(opcode, entry);
            else next = Math.min(next, entry.deadline);
        }
        if (next !== Infinity) schedule(next, now);
    }
    function grow(prev, length) {
        const previous = prev?.buffer.length || 0;
        if (capacity - previous + length > 2 * MAX) {
            for (const entry of fragments.values()) {
                if (entry === prev || entry.buffer.length === entry.length) continue;
                const compact = Buffer.allocUnsafeSlow(entry.length);
                entry.buffer.copy(compact, 0, 0, entry.length);
                capacity -= entry.buffer.length - entry.length;
                entry.buffer = compact;
            }
        }
        const available = 2 * MAX - capacity + previous;
        const buffer = Buffer.allocUnsafeSlow(Math.min(MAX, available, Math.max(length, previous * 2)));
        if (prev) prev.buffer.copy(buffer, 0, 0, prev.length);
        capacity += buffer.length - previous;
        return buffer;
    }
    const decode = bytes => {
        const now = Date.now();
        if (now >= expiresAt) expire();
        const raw = gunzipSync(bytes[0] === 64 ? bytes.subarray(1) : bytes, { maxOutputLength: MAX });
        if (raw.length < 8) throw new Error('DragonCore header truncated');
        const opcode = raw.readInt32BE(0), complete = raw.readInt32BE(4);
        let body = raw.subarray(8);
        const prev = fragments.get(opcode);
        if (complete === 0) {
            const length = (prev?.length || 0) + body.length;
            if (length > MAX || pendingBytes + body.length > 2 * MAX || (!prev && fragments.size >= 32)) {
                if (prev) discard(opcode, prev);
                throw new Error('DragonCore fragments too large');
            }
            const buffer = prev && prev.buffer.length >= length ? prev.buffer : grow(prev, length);
            body.copy(buffer, prev?.length || 0);
            pendingBytes += body.length;
            const deadline = now + FRAGMENT_TTL;
            fragments.set(opcode, { buffer, length, deadline });
            if (!timer) schedule(deadline, now);
            return null;
        }
        if (complete !== 1) throw new Error('Unknown DragonCore fragment flag');
        if (prev) {
            body = prev.buffer.subarray(0, prev.length);
            discard(opcode, prev);
        }
        let offset = 0;
        const readInt = () => { if (offset + 4 > body.length) throw new Error('truncated integer'); const n = body.readInt32BE(offset); offset += 4; return n; };
        const readString = (summary = false) => {
            const length = readInt();
            if (length < 0 || length > MAX || offset + length > body.length) throw new Error('truncated string');
            const start = offset;
            offset += length;
            return summary ? preview(body, start, offset) : body.toString('utf8', start, offset);
        };
        if (opcode === 2) return { opcode, config: { name: readString().replace(/\\/g, '/'), text: readString() } };
        if (opcode === 14) {
            const n = readInt(); if (n < 0 || n > 256) throw new Error('too many keys');
            return { opcode, keys: Array.from({ length: n }, () => readString()) };
        }
        if (opcode === 16) return { opcode, slot: { identifier: readString(), data: body.subarray(offset).toString('base64') } };
        if (opcode === 100) {
            const name = readString(), action = readString(true);
            if (['opengui', 'closegui'].includes(action)) return { opcode, gui: { name, action } };
            // 同一 opcode 也用于组件更新表达式。只保留诊断摘要，不执行，不改变菜单生命周期。
            return { opcode, guiUpdate: { name, text: action }, bytes: body.length };
        }
        return { opcode, bytes: body.length, text: preview(body) };
    };
    decode.clear = () => {
        cancelExpiry();
        fragments.clear();
        capacity = pendingBytes = 0;
    };
    return decode;
}
function writeString(value) {
    if (typeof value !== 'string') throw Error('DragonCore argument must be a string');
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length > 131072) throw Error('DragonCore string too large');
    const length = []; let n = bytes.length;
    do { let v = n & 127; n >>>= 7; if (n) v |= 128; length.push(v); } while (n);
    return Buffer.concat([Buffer.from(length), bytes]);
}
// 2.4.71 客户端的发包格式与服务端下发 gzip 格式不同，不能互相套用。
function encodeDragonKey(key) {
    const encoded = writeString(key);
    if (!key || Buffer.byteLength(key) > 32) throw Error('DragonCore key too large');
    return Buffer.concat([Buffer.from([64, 0, 0, 0, 5]), encoded, Buffer.from([0, 0, 0, 1]), encoded]);
}
function encodeDragonEvent(event, args) {
    if (!event || !Array.isArray(args) || args.length > 128) throw Error('DragonCore event arguments invalid');
    const count = Buffer.alloc(4); count.writeInt32BE(args.length);
    const packet = Buffer.concat([Buffer.from([64, 0, 0, 0, 100]), writeString(event), count, ...args.map(writeString)]);
    if (packet.length > MAX) throw Error('DragonCore event too large');
    return packet;
}
module.exports = { createDragonDecoder, encodeDragonKey, encodeDragonEvent };
