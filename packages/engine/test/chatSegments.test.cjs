/* 聊天 JSON 组件解析单测：RPG 服「可点击/可悬浮」消息是日志页核心交互，解析错会丢按钮或样式。 */
const test = require('node:test');
const assert = require('node:assert');
const { flattenChatText, extractHoverText, extractChatSegments, interactiveSegments } = require('../src/utils/chatSegments.js');

test('flattenChatText: 字符串/数组/嵌套 extra 展平', () => {
  assert.equal(flattenChatText(null), '');
  assert.equal(flattenChatText('hi'), 'hi');
  assert.equal(flattenChatText(['a', { text: 'b' }]), 'ab');
  assert.equal(flattenChatText({ text: 'x', extra: [{ text: 'y', extra: ['z'] }] }), 'xyz');
});

test('extractHoverText: show_item 提取物品 id', () => {
  assert.equal(extractHoverText({ action: 'show_item', contents: { id: 'minecraft:diamond_sword' } }), '[物品] diamond_sword');
  assert.equal(extractHoverText({ action: 'show_item', value: 'minecraft:stick' }), '[物品] stick');
});

test('extractHoverText: show_text 展平并洗掉色码；空值返回 undefined', () => {
  assert.equal(extractHoverText({ action: 'show_text', value: '§a点击§b传送' }), '点击传送');
  assert.equal(extractHoverText({ action: 'show_text', contents: { text: '提示', extra: ['!'] } }), '提示!');
  assert.equal(extractHoverText(null), undefined);
  assert.equal(extractHoverText({ action: 'show_text' }), undefined);
});

test('extractChatSegments: click/hover 与样式沿 extra 继承', () => {
  const out = [];
  extractChatSegments({
    text: '点我',
    color: 'gold',
    clickEvent: { action: 'run_command', value: '/warp home' },
    extra: [{ text: '（子片段继承）' }, { text: '换色', color: 'red' }],
  }, {}, out);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0].click, { action: 'run_command', value: '/warp home' });
  assert.equal(out[1].click.value, '/warp home'); // 继承父 click
  assert.equal(out[1].color, 'gold');
  assert.equal(out[2].color, 'red'); // 子级覆盖颜色
});

test('extractChatSegments: snake_case 事件名（1.20+ click_event）也识别', () => {
  const out = [];
  extractChatSegments({ text: 'go', click_event: { action: 'suggest_command', value: '/spawn' } }, {}, out);
  assert.equal(out[0].click.action, 'suggest_command');
});

test('extractChatSegments: 片段数量上限 150（恶意超深树不炸）', () => {
  const deep = { text: 'x', extra: [] };
  let cur = deep;
  for (let i = 0; i < 500; i++) { const n = { text: 'x', extra: [] }; cur.extra.push(n); cur = n; }
  const out = [];
  extractChatSegments(deep, {}, out);
  assert.ok(out.length <= 151);
});

test('普通聊天不读取样式，嵌套交互与原有片段解析结果相同', () => {
  let reads = 0;
  const plain = { text: '公告', extra: ['a', { text: 'b', get color() { reads++; return 'gold'; } }] };
  assert.equal(interactiveSegments(plain), null);
  assert.equal(reads, 0);
  const click = { action: 'suggest_command', value: '/help' };
  const hover = { action: 'show_text', contents: { text: '提示' } };
  let nested = { text: '按钮', clickEvent: click };
  for (let depth = 0; depth < 80; depth++) nested = { extra: [nested] };
  for (const node of [
    null, '普通', plain, nested,
    { text: '公告', extra: ['前缀', { click_event: click, extra: ['按钮'] }] },
    { hover_event: hover, extra: [{ text: '标题' }] },
    { text: '无效提示', hoverEvent: {} },
    { text: '按钮', extra: Array(180).fill({ text: '按钮', clickEvent: click }) },
  ]) {
    const expected = [];
    extractChatSegments(node, {}, expected);
    assert.deepStrictEqual(interactiveSegments(node), expected.some(item => item.click || item.hover) ? expected : null);
  }
});

test('消息入口保持普通日志合并、交互日志直发和无人观看时的行为', context => {
  const { EventEmitter } = require('node:events');
  const { mixin } = require('../src/instance/events');
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [];
  const bot = new EventEmitter();
  const inst = {
    bot, config: { settings: {} }, msgBuffer: '', hasWatchers: () => true,
    io: { to() { return this; }, emit(key, value) { events.push([key, value]); } },
  };
  mixin.setupEvents.call(inst);
  const plain = { json: { text: '公告' }, toMotd: () => '公告' };
  const button = { json: { text: '查看', clickEvent: { action: 'suggest_command', value: '/help' } }, toMotd: () => '查看' };
  bot.emit('message', plain);
  bot.emit('message', button);
  assert.equal(events.length, 1);
  assert.equal(events[0][1].segments[0].click.value, '/help');
  inst.hasWatchers = () => false;
  bot.emit('message', button);
  context.mock.timers.tick(100);
  assert.equal(events.length, 2);
  assert.equal(events[1][1].msg, '公告\n查看');
  inst._detachCoreEvents();
  assert.equal(bot.listenerCount('message'), 0);
});
