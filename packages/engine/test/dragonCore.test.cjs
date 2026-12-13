const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { gzipSync } = require('zlib');
const { createDragonDecoder, encodeDragonKey, encodeDragonEvent } = require('../src/modules/dragoncore_codec');
const { attachDragonCore } = require('../src/modules/dragoncore/runtime');
const { getProfile, configureProfile } = require('../src/modules/dragoncore/profiles');
const actions = require('../src/modules/scriptActions/mod_gui');
function string(value) { const b = Buffer.from(value); const n = Buffer.alloc(4); n.writeInt32BE(b.length); return Buffer.concat([n, b]); }
function packet(opcode, body, complete = 1) {
    const header = Buffer.alloc(8); header.writeInt32BE(opcode); header.writeInt32BE(complete, 4);
    return { channel: 'dragoncore:main', data: gzipSync(Buffer.concat([header, body])) };
}
function fixture(host = 'mc.example.test') {
    const client = new EventEmitter(), sent = []; client.state = 'play'; client.write = (type, data) => sent.push({ type, ...data });
    const config = { host, port: 25565, username: 'test' };
    config.settings = { dragonCore: configureProfile(config, { enabled: true, keys: ['G', 'T'] }) };
    const inst = { config, bot: { _client: client, entity: {}, version: '1.12.2', inventory: {} } };
    return { client, sent, inst, core: attachDragonCore(inst, client) };
}
test('按键编码保持已验证的 G 包字节，事件参数使用 UTF-8 而不是 JS 字符数', () => {
    assert.equal(encodeDragonKey('G').toString('hex'), '40000000050147000000010147');
    const event = encodeDragonEvent('DragonCore_RetrieveSlot', ['法宝槽位']);
    assert.equal(event.subarray(-13).toString('hex'), `0c${Buffer.from('法宝槽位').toString('hex')}`);
    assert.throws(() => encodeDragonEvent('event', Array(129).fill('x')), /invalid/);
    assert.throws(() => encodeDragonKey('x'.repeat(33)), /too large/);
});
test('同一连接只有一个解码器，分片、菜单观察者共用同一结果，账号数据相互隔离', () => {
    const a = fixture(), b = fixture();
    assert.equal(attachDragonCore(a.inst, a.client), a.core);
    assert.equal(a.client.listenerCount('custom_payload'), 1);
    const body = Buffer.concat([string('Gui/demo.yml'), string('字段: 值')]);
    a.client.emit('custom_payload', packet(2, body.subarray(0, 9), 0));
    a.client.emit('custom_payload', packet(2, body.subarray(9), 0));
    const last = packet(2, Buffer.alloc(0)); a.client.emit('custom_payload', last);
    assert.equal(a.core.decodePacket(last).config.text, '字段: 值');
    assert.equal(a.core.inspect().revision, 1);
    assert.equal(b.core.inspect().configs.length, 0);
    assert.equal(a.sent.length, 0);
    a.client.emit('end'); b.client.emit('end');
});
test('龙核交错分片按有效长度解码，跨片中文和多次扩容不带入未写入字节', context => {
    const decode = createDragonDecoder();
    const text = '中文AB'.repeat(1023);
    const body = Buffer.concat([string('example'), string(text)]);
    const parts = [];
    for (let start = 0; start < body.length; start += 59) parts.push(packet(2, body.subarray(start, start + 59), 0));
    const end = packet(2, Buffer.alloc(0));
    const second = packet(88, Buffer.from('abc'), 0);
    const extra = packet(88, Buffer.from('xy'), 0);
    const finish = packet(88, Buffer.alloc(0));
    const alloc = context.mock.method(Buffer, 'allocUnsafeSlow');
    for (const part of parts) assert.equal(decode(part.data), null);
    assert.ok(alloc.mock.callCount() <= Math.ceil(Math.log2(parts.length)) + 1);
    alloc.mock.restore();
    decode(second.data);
    decode(extra.data);
    assert.deepEqual(decode(end.data).config, { name: 'example', text });
    assert.deepEqual(decode(finish.data), { opcode: 88, bytes: 5, text: 'abcxy' });
    assert.equal(decode(finish.data).bytes, 0);
});

test('龙核分片在超限、过期和提交后释放额度，并限制不同操作码的数量', context => {
    context.mock.timers.enable({ apis: ['Date'], now: 1000 });
    const decode = createDragonDecoder();
    const append = (opcode, size) => decode(packet(opcode, Buffer.alloc(size), 0).data);
    for (let index = 0; index < 32; index++) append(1000 + index, 1);
    assert.throws(() => append(1032, 1), /too large/);
    context.mock.timers.tick(30001);
    const half = 2 * 1024 * 1024;
    for (const opcode of [101, 102]) {
        append(opcode, half);
        append(opcode, half);
    }
    assert.throws(() => append(103, 1), /too large/);
    assert.throws(() => append(102, 1), /too large/);
    append(103, half);
    assert.equal(decode(packet(101, Buffer.alloc(0)).data).bytes, 2 * half);
    append(104, half);
    append(104, half);
    context.mock.timers.tick(30001);
    assert.equal(decode(packet(104, Buffer.from('new')).data).text, 'new');
});

test('龙核预分配空间不足时先回收空余容量，仍能接收满额交错数据', () => {
    const decode = createDragonDecoder();
    const half = 2 * 1024 * 1024;
    const append = (opcode, size) => decode(packet(opcode, Buffer.alloc(size, 65), 0).data);
    for (const opcode of [81, 82]) {
        append(opcode, half);
        append(opcode, 1);
    }
    append(83, half);
    append(83, half - 2);
    assert.throws(() => append(84, 1), /too large/);
    for (const opcode of [83, 82, 81]) {
        const result = decode(packet(opcode, Buffer.alloc(0)).data);
        assert.equal(result.bytes, opcode === 83 ? 2 * half - 2 : half + 1);
        assert.equal(result.text, 'A'.repeat(2000));
    }
});

test('只有待收分片持有一个回收定时器，空闲过期、切世界和断开都会主动清理', context => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const timer = context.mock.method(globalThis, 'setTimeout');
    const cancel = context.mock.method(globalThis, 'clearTimeout');
    const { inst, core, client } = fixture();
    const append = opcode => client.emit('custom_payload', packet(opcode, Buffer.from('partial'), 0));
    assert.equal(timer.mock.callCount(), 0);
    append(90);
    context.mock.timers.tick(1000);
    append(91);
    append(91);
    assert.equal(timer.mock.callCount(), 1);
    context.mock.timers.tick(29001);
    assert.equal(timer.mock.callCount(), 2);
    context.mock.timers.tick(1000);
    const afterExpiry = cancel.mock.callCount();
    assert.ok(afterExpiry >= 2);
    assert.equal(core.decodePacket(packet(91, Buffer.from('fresh'))).text, 'fresh');
    assert.equal(cancel.mock.callCount(), afterExpiry);
    append(91);
    inst._worldEpoch = 2;
    core.checkWorld();
    assert.equal(cancel.mock.callCount(), afterExpiry + 1);
    append(91);
    client.emit('end');
    assert.equal(cancel.mock.callCount(), afterExpiry + 2);
    context.mock.timers.tick(60000);
    assert.equal(timer.mock.callCount(), 4);
});

test('长诊断摘要保留 UTF-16 截断位置，配置正文和按键不截断', () => {
    const decode = createDragonDecoder();
    const text = '汉'.repeat(1999) + '🔎'.repeat(20000);
    const expected = text.slice(0, 2000);
    assert.equal(decode(packet(90, Buffer.from(text)).data).text, expected);
    assert.equal(decode(packet(100, Buffer.concat([string('demo'), string(text)])).data).guiUpdate.text, expected);
    assert.equal(decode(packet(2, Buffer.concat([string('demo'), string(text)])).data).config.text, text);
    const count = Buffer.alloc(4);
    count.writeInt32BE(2);
    assert.deepEqual(decode(packet(14, Buffer.concat([count, string('G'), string(text)])).data).keys, ['G', text]);
});

test('历史诊断只保存短标签，实时事件和原解码结果保留完整标识', () => {
    const { client, core } = fixture();
    const name = `${'名'.repeat(511)}🔎${'x'.repeat(65536)}`;
    const gui = packet(100, Buffer.concat([string(name), string('update')]));
    const slot = packet(16, string(name));
    const received = [];
    core.events.on('packet', data => received.push(data));
    client.emit('custom_payload', gui);
    client.emit('custom_payload', slot);
    assert.equal(core.state.packets[0].guiUpdate.name, name.slice(0, 512));
    assert.equal(core.state.packets[1].slot, name.slice(0, 512));
    assert.equal(received[0].guiUpdate.name, name);
    assert.equal(core.decodePacket(slot).slot.identifier, name);
    client.emit('end');
});

test('重新加载协议工厂会复用活跃连接，新连接仍建立独立状态', () => {
    const { inst, client, core } = fixture();
    const file = require.resolve('../src/modules/dragoncore/runtime'); delete require.cache[file];
    const updated = require(file);
    assert.equal(updated.attachDragonCore(inst, client), core);
    assert.equal(client.listenerCount('custom_payload'), 1);
    client.emit('end');
    const next = new EventEmitter(); inst.bot._client = next;
    const newCore = updated.attachDragonCore(inst, next);
    assert.notEqual(newCore, core);
    assert.equal(newCore.inspect().revision, 0);
    next.emit('end');
});
test('其他服务器被动观察不发包，必须显式绑定端点；换服后配置失效', () => {
    const { inst, core, client, sent } = fixture('other.example');
    delete inst.config.settings;
    client.emit('custom_payload', packet(2, Buffer.concat([string('__proto__'), string('只读')])));
    assert.equal(core.config('__proto__').text, '只读');
    assert.equal(Object.getPrototypeOf(core.state.dragonConfigs), null);
    assert.equal(sent.length, 0);
    assert.throws(() => core.pressKey('T'), /未启用/);
    inst.config.settings = { dragonCore: configureProfile(inst.config, { enabled: true, keys: ['R'] }) };
    assert.throws(() => core.pressKey('T'), /未配置/);
    assert.equal(core.pressKey('R').sent, true);
    inst.config.host = 'third.example'; assert.equal(getProfile(inst.config), null);
    assert.throws(() => core.pressKey('R'), /未启用/);
    client.emit('end');
});
test('等待新界面不会误用旧页面，关闭连接后清理等待监听', async () => {
    const { core, client } = fixture();
    client.emit('custom_payload', packet(100, Buffer.concat([string('灵宝'), string('opengui')])));
    const afterRevision = core.revision;
    const waiting = core.waitForGui({ name: '灵宝', afterRevision, timeoutMs: 500 });
    setImmediate(() => client.emit('custom_payload', packet(100, Buffer.concat([string('灵宝'), string('opengui')]))));
    assert.ok((await waiting).revision > afterRevision);
    assert.equal(core.events.listenerCount('packet'), 0);
    const disconnected = core.waitForGui({ name: '别的界面', timeoutMs: 500 });
    client.emit('end'); await assert.rejects(disconnected, /连接已关闭/);
    assert.equal(client.listenerCount('custom_payload'), 0);
});
test('服务器组件表达式只读记录，不执行，也不冒充新开/关闭界面', () => {
    const { core, client } = fixture();
    client.emit('custom_payload', packet(100, Buffer.concat([string('灵宝'), string('opengui')])));
    const guiRevision = core.inspect().lastGui.revision;
    client.emit('custom_payload', packet(100, Buffer.concat([string('gui-ride-view'), string("方法.设置组件值('坐骑模型','entity','00000000-fa49-3799-9f1d-bc9185841119');")])));
    assert.equal(core.inspect().currentGui, '灵宝');
    assert.equal(core.inspect().lastGui.revision, guiRevision);
    assert.equal(core.inspect().errors, 0);
    assert.equal(core.state.packets.at(-1).guiUpdate.name, 'gui-ride-view');
    client.emit('end');
});
test('只有界面回包算打开；脚本中止会撤销等待，游标持物时不发送按键', async () => {
    const { core, inst, client, sent } = fixture(); const ctx = {};
    inst.bot.inventory.selectedItem = { count: 1 };
    assert.throws(() => core.pressKey('T'), /鼠标/); assert.equal(sent.length, 0);
    inst.bot.inventory.selectedItem = null;
    const waiting = actions.dragoncore_wait_gui({ botInstance: inst, bot: inst.bot, emitLog() {} }, { name: '法宝' }, ctx);
    ctx.aborted = true; await assert.rejects(waiting, /取消/);
    assert.equal(core.events.listenerCount('packet'), 0);
    client.emit('end');
});
test('脚本点击必须有已读取快照，重名按钮不猜测也不提交', async () => {
    const { inst, client, sent } = fixture();
    const deps = { botInstance: inst, emitLog() {} };
    await assert.rejects(actions.mod_click(deps, { label: '兑换' }, {}), /先用 mod_key/);
    await assert.rejects(actions.mod_click(deps, { label: '兑换' }, { modMenu: { buttons: [
        { label: '兑换', supported: true }, { label: '兑换', supported: true },
    ] } }), /唯一/);
    assert.equal(sent.length, 0); client.emit('end');
});
