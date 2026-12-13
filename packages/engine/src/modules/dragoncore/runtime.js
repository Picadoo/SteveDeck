// 每个 Minecraft 连接一个被动接收器；不执行服务器下发的 YAML/表达式。
const { EventEmitter } = require('events');
const { gunzipSync } = require('node:zlib');
const { createDragonDecoder, encodeDragonKey } = require('../dragoncore_codec');
const { getProfile, keyName, PROTOCOL } = require('./profiles');
const CHANNEL = 'dragoncore:main';
const clients = new WeakMap();
const ended = new WeakSet();
function diagnosticLabel(value) {
    return value?.length > 512 ? Buffer.from(value.slice(0, 512), 'utf16le').toString('utf16le') : value;
}
function attachDragonCore(inst, client, seed) {
    if (!client || ended.has(client) || (inst.bot?._client && inst.bot._client !== client))
        throw Error('机器人没有可用的 Minecraft 连接');
    const existing = clients.get(client) || (inst._dragonCoreClient === client ? inst._dragonCore : null);
    if (existing) return existing;
    inst._dragonCore?.close?.();
    const bot = inst.bot, epoch = inst._epoch, events = new EventEmitter();
    let world = inst._worldEpoch, spawned = inst._hasSpawned ?? !!bot?.entity, spawning = false;
    const decode = createDragonDecoder();
    let decoded = new WeakMap();
    let vexDecoded;
    const state = seed || { username: inst.config.username, startedAt: Date.now(), packets: [],
        dragonConfigs: Object.create(null), dragonSlots: Object.create(null), dragonKeys: [], errors: 0 };
    state.dragonConfigs = Object.assign(Object.create(null), state.dragonConfigs);
    state.dragonSlots = Object.assign(Object.create(null), state.dragonSlots);
    let configBytes = Object.values(state.dragonConfigs).reduce((sum, x) => sum + Buffer.byteLength(x.text), 0);
    let revision = 0, lastGui = null, currentGui = null, closed = false, registered = false;
    let errors = 0, lastError;
    const active = () => !closed && !inst.destroyed && inst.bot === bot && inst._epoch === epoch
        && bot?._client === client && !client.ended;
    const clearLiveState = () => {
        decode.clear();
        decoded = new WeakMap();
        vexDecoded = undefined;
        registered = false;
        currentGui = lastGui = null;
        state.dragonSlots = Object.create(null);
        state.dragonConfigs = Object.create(null);
        state.dragonKeys = [];
        state.packets = [];
        configBytes = 0;
    };
    const resetWorld = () => {
        world = inst._worldEpoch;
        clearLiveState();
        inst._menuChannelsRegistered = inst._vexVersionSent = false;
        events.emit('reset');
    };
    const checkWorld = () => {
        if (!active() || world === inst._worldEpoch) return;
        if (spawning) world = inst._worldEpoch;
        else resetWorld();
    };
    const onSpawn = () => {
        if (!active()) return;
        if (spawned) resetWorld();
        spawned = spawning = true;
        world = inst._worldEpoch;
        queueMicrotask(() => {
            checkWorld();
            spawning = false;
        });
    };
    const decodePacket = p => {
        if (!active() || p?.channel !== CHANNEL) return null;
        checkWorld();
        if (decoded.has(p)) return decoded.get(p);
        // 同一数据包只解压一次；所有菜单观察者共享分片状态。
        decoded.set(p, null);
        if (!Buffer.isBuffer(p.data) || p.data.length > 4 * 1024 * 1024) throw Error('DragonCore packet too large');
        const packet = decode(p.data); decoded.set(p, packet); return packet;
    };
    const decodeVexPacket = (packet, observer = false) => {
        if (!active() || packet?.channel !== 'VexView') return null;
        checkWorld();
        const limit = observer ? 524288 : 262144;
        const cached = vexDecoded?.get(packet);
        if (cached && cached.input === packet.data) {
            if (cached.length > limit) throw Error('VexView packet too large');
            return cached.value;
        }
        const raw = gunzipSync(packet.data, { maxOutputLength: limit });
        const value = JSON.parse(raw.toString('utf8'));
        vexDecoded ??= new WeakMap();
        vexDecoded.set(packet, { input: packet.data, length: raw.length, value });
        return value;
    };
    const listener = p => {
        if (p?.channel !== CHANNEL) return;
        try {
            const packet = decodePacket(p); if (!packet) return;
            const at = Date.now();
            if (packet.config) {
                const { name, text } = packet.config, old = state.dragonConfigs[name];
                const size = configBytes - Buffer.byteLength(old?.text || '') + Buffer.byteLength(text);
                if (name.length > 512 || size > 16 * 1024 * 1024 || (!old && Object.keys(state.dragonConfigs).length >= 256)) throw Error('config limit');
                state.dragonConfigs[name] = { text, at }; configBytes = size;
            }
            if (packet.keys) {
                if (packet.keys.some(key => key.length > 512)) throw Error('key limit');
                state.dragonKeys = packet.keys;
            }
            if (packet.slot && packet.slot.identifier.length <= 120 && packet.slot.data.length <= 180000
                && (Object.hasOwn(state.dragonSlots, packet.slot.identifier) || Object.keys(state.dragonSlots).length < 256))
                state.dragonSlots[packet.slot.identifier] = { data: packet.slot.data, at, revision: revision + 1 };
            if (packet.gui) {
                if (packet.gui.name.length > 512 || packet.gui.action.length > 32) throw Error('gui limit');
                lastGui = { ...packet.gui, at, revision: revision + 1 };
                if (packet.gui.action === 'opengui') currentGui = packet.gui.name;
                else if (packet.gui.action === 'closegui') currentGui = null;
            }
            revision++;
            const update = packet.guiUpdate;
            state.packets.push({ at, channel: CHANNEL, opcode: packet.opcode, config: packet.config?.name,
                slot: diagnosticLabel(packet.slot?.identifier), gui: packet.gui,
                guiUpdate: update && { name: diagnosticLabel(update.name), text: update.text },
                bytes: packet.bytes, data: packet.text });
            if (state.packets.length > 40) state.packets.shift();
            if (packet.gui) events.emit('gui', lastGui);
            events.emit('packet', packet);
        } catch (err) { state.errors++; errors++; lastError = String(err.message).slice(0, 200); state.lastError = lastError; }
    };
    const close = () => {
        if (closed) return;
        closed = true;
        ended.add(client);
        clients.delete(client);
        client.removeListener('custom_payload', listener);
        client.removeListener('end', close);
        bot?.removeListener?.('spawn', onSpawn);
        events.emit('closed');
        events.removeAllListeners();
        clearLiveState();
        if (inst._dragonCore === core) {
            inst._dragonCore = inst._dragonCoreClient = inst._vexMenuState = null;
            inst._menuChannelsRegistered = inst._vexVersionSent = false;
        }
    };
    const core = {
        get state() { checkWorld(); return state; },
        events, decodePacket, decodeVexPacket, close, active, checkWorld,
        get revision() { return revision; },
        inspect() {
            checkWorld();
            const profile = getProfile(inst.config);
            return { protocol: PROTOCOL, version: inst.bot?.version || inst.config.version, connected: active(),
                profile: profile?.id || null, enabled: !!profile, revision, currentGui, lastGui,
                keys: [...state.dragonKeys], configuredKeys: profile?.keys || [],
                configs: Object.entries(state.dragonConfigs).map(([name, v]) => ({ name, bytes: Buffer.byteLength(v.text), at: v.at })),
                slotKeys: Object.keys(state.dragonSlots), errors, historicalErrors: state.errors - errors, lastError };
        },
        config(name) {
            checkWorld();
            if (typeof name !== 'string' || name.length > 512) throw Error('配置名无效');
            const normalized = name.replace(/\\/g, '/').toLowerCase();
            const entry = Object.entries(state.dragonConfigs).find(([n]) => n.toLowerCase() === normalized);
            if (!entry) throw Error('尚未收到此龙核心配置');
            return { name: entry[0], ...entry[1] };
        },
        pressKey(value) {
            checkWorld();
            const profile = getProfile(inst.config), key = keyName(value);
            if (!profile) throw Error('此端点未启用龙核心适配，请先配置服务器绑定');
            if (!active() || client.state !== 'play' || !bot.entity) throw Error('机器人未在线');
            if (inst.bot.version !== '1.12.2') throw Error('当前龙核心协议仅验证过 Minecraft 1.12.2 / DragonCore 2.4.71');
            if (!profile.keys.includes(key) && !state.dragonKeys.some(k => String(k).toUpperCase() === key)) throw Error('未配置或未收到此按键绑定');
            if (inst.bot.currentWindow || inst.bot.inventory?.selectedItem) throw Error('请先关闭箱子界面并放回鼠标物品');
            if (!registered) {
                const expectedWorld = inst._worldEpoch;
                client.write('custom_payload', { channel: 'REGISTER', data: Buffer.from(CHANNEL) });
                if (!active() || expectedWorld !== inst._worldEpoch) throw Error('机器人连接或世界已变化');
                registered = true;
            }
            const afterRevision = revision;
            client.write('custom_payload', { channel: CHANNEL, data: encodeDragonKey(key) });
            return { sent: true, key, afterRevision }; // sent 仅表示已发包，界面是否打开由回包判断。
        },
        waitForGui({ name, afterRevision = -1, timeoutMs = 4000, cancelled } = {}) {
            if (typeof name !== 'string' || !name || name.length > 512 || !Number.isInteger(afterRevision) || afterRevision < -1
                || !Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000
                || (cancelled !== undefined && typeof cancelled !== 'function')) throw Error('等待界面参数无效');
            checkWorld();
            const expectedWorld = inst._worldEpoch;
            return new Promise((resolve, reject) => {
                let done = false;
                const finish = (error, value) => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    clearInterval(poll);
                    events.removeListener('gui', check);
                    events.removeListener('closed', cancel);
                    events.removeListener('reset', cancel);
                    error ? reject(error) : resolve(value);
                };
                const cancel = () => finish(Error('龙核心等待已取消或连接已关闭'));
                const check = () => {
                    try {
                        if (!active() || expectedWorld !== inst._worldEpoch || cancelled?.()) return cancel();
                    } catch (error) { return finish(error); }
                    if (currentGui === name && lastGui?.action === 'opengui' && lastGui.revision > afterRevision) finish(null, { ...lastGui });
                };
                const timer = setTimeout(() => { check(); finish(Error(`等待龙核心界面超时：${name}`)); }, timeoutMs);
                const poll = cancelled ? setInterval(check, 100) : null;
                events.on('gui', check);
                events.on('closed', cancel);
                events.on('reset', cancel);
                check();
            });
        },
    };
    clients.set(client, core); client.on('custom_payload', listener);
    inst._dragonCore = core;
    inst._dragonCoreClient = client;
    inst._menuChannelsRegistered = inst._vexVersionSent = false;
    inst._vexMenuState = null;
    client.once('end', close);
    bot?.on?.('spawn', onSpawn);
    (inst.cleanupHooks ??= []).push(close);
    return core;
}
function getDragonCore(inst) {
    const core = attachDragonCore(inst, inst.bot?._client);
    core.checkWorld();
    return core;
}
module.exports = { CHANNEL, attachDragonCore, getDragonCore };
