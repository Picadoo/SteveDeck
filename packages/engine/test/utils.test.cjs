/* 引擎纯函数工具单测：聊天安全过滤 / 致命断开判定 / GUI 槽位匹配 / 实体名牌解析。
   这些是最适合单测的纯逻辑（此前零覆盖），直接测源码 JS（无需构建）。 */
const test = require('node:test');
const assert = require('node:assert');

const { isChatBlocked } = require('../src/utils/chatSafety.js');
const { isFatalKick, isForgeRequiredKick, isMaintenanceKick, extractText } = require('../src/utils/reconnectPolicy.js');
const { slotText, findMatchingSlot } = require('../src/utils/guiMatch.js');
const {
  stripMcCodes,
  flattenChatComponent,
  entityDisplayName,
  extractCustomEntityName,
  isArmorStand,
  hologramNameFor,
} = require('../src/utils/entityName.js');

// ===== chatSafety =====

test('chatSafety：危险命令拦截、白名单放行、未知命令默认放行', () => {
  assert.equal(isChatBlocked('/op me'), true);
  assert.equal(isChatBlocked('/gamemode creative'), true);
  assert.equal(isChatBlocked('/lp user x permission set *'), true, '权限插件提权命令在黑名单');
  assert.equal(isChatBlocked('/login abc123'), false, '登录类白名单放行');
  assert.equal(isChatBlocked('/home'), false);
  assert.equal(isChatBlocked('/job join miner'), false, 'RPG 自定义命令默认放行');
  assert.equal(isChatBlocked('大家好'), false, '普通聊天放行');
});

test('chatSafety：绕过手段——命名空间前缀、换行/DEL 注入、超长；且不误杀合法相似前缀命令', () => {
  assert.equal(isChatBlocked('/minecraft:gamemode creative'), true, '去命名空间后仍命中黑名单');
  assert.equal(isChatBlocked('/op'), true, '无参数危险命令仍拦截');
  assert.equal(isChatBlocked('/minecraft:op'), true, '无参数带命名空间危险命令仍拦截');
  assert.equal(isChatBlocked('hello\n/op me'), true, '换行夹带第二条命令一律拒绝');
  assert.equal(isChatBlocked('hello\x7fworld'), true, 'DEL 控制字符拒绝');
  assert.equal(isChatBlocked('a'.repeat(300)), true, '超长消息拒绝');
  assert.equal(isChatBlocked(''), true);
  assert.equal(isChatBlocked(null), true);
  // 合法 RPG 常用指令不得被 /ban、/op、/tp、/give、/kill 误杀
  assert.equal(isChatBlocked('/bank'), false, '/bank 不得被 /ban 误杀');
  assert.equal(isChatBlocked('/bank deposit 100'), false);
  assert.equal(isChatBlocked('/openmenu'), false, '/openmenu 不得被 /op 误杀');
  assert.equal(isChatBlocked('/tpahere Steve'), false, '/tpahere 不得被 /tp 误杀');
  assert.equal(isChatBlocked('/giveaway join'), false, '/giveaway 不得被 /give 误杀');
  assert.equal(isChatBlocked('/kills'), false, '/kills 不得被 /kill 误杀');
});

// ===== reconnectPolicy =====

test('reconnectPolicy：致命断开判定', () => {
  assert.equal(isFatalKick('You are banned from this server'), true);
  assert.equal(isFatalKick('§c你已被封禁'), true, '带色码也能命中');
  assert.equal(isFatalKick('Outdated client! Please use 1.16.5'), true);
  assert.equal(isFatalKick({ text: 'This server requires FML/Forge to be installed on the client' }), true, 'JSON 组件形态');
  assert.equal(isFatalKick('Internal server error'), false, '普通错误可重连');
  assert.equal(isFatalKick('Welcome to Forge Craft!'), false, '服务器名含 forge 不误判致命');
  assert.equal(isFatalKick(null), false);
});

test('reconnectPolicy：白名单类降级为维护型（低频重试而非永久停止）', () => {
  // 服务器维护重启临时开白名单是常见场景——归永久致命会让 bot 维护结束也永不回来
  assert.equal(isMaintenanceKick('You are not white-listed on this server!'), true);
  assert.equal(isMaintenanceKick('§e白名单模式已开启'), true);
  assert.equal(isFatalKick('You are not white-listed on this server!'), false, '不再算永久致命');
  assert.equal(isMaintenanceKick('You are banned'), false, '封禁不算维护');
  assert.equal(isMaintenanceKick(null), false);
});

test('reconnectPolicy：需要 Forge/FML 踢出识别（自动切换 Forge 回退用）', () => {
  assert.equal(isForgeRequiredKick({ text: 'This server requires FML/Forge to be installed on the client' }), true);
  assert.equal(isForgeRequiredKick('This server has mods that require FML/Forge on the client'), true);
  assert.equal(isForgeRequiredKick('Server requires Forge'), true);
  assert.equal(isForgeRequiredKick('§c本服需要安装 Forge 客户端才能进入'), true);
  assert.equal(isForgeRequiredKick('Welcome to Forge Craft!'), false, '服务器名含 forge 不误判');
  assert.equal(isForgeRequiredKick('You are banned'), false);
  assert.equal(isForgeRequiredKick(null), false);
});

test('reconnectPolicy：extractText 兼容字符串/组件/extra', () => {
  assert.equal(extractText('plain'), 'plain');
  assert.equal(extractText({ text: 'a', extra: ['b', { text: 'c' }] }), 'abc');
  assert.equal(extractText(null), '');
});

// ===== guiMatch =====

test('guiMatch：名字/lore 匹配、槽位范围、色码清洗', () => {
  const slots = [
    { name: 'stone', displayName: 'Stone' },
    { name: 'paper', displayName: '§a每日§b签到' },
    {
      name: 'paper',
      displayName: 'VIP菜单',
      nbt: { value: { display: { value: { Lore: { value: { value: ['§7点击打开商店'] } } } } } },
    },
  ];
  assert.equal(findMatchingSlot(slots, '签到'), 1, '显示名含色码也能按看到的字匹配');
  assert.equal(findMatchingSlot(slots, '商店', { matchLore: true }), 2, 'lore 匹配需显式开启');
  assert.equal(findMatchingSlot(slots, '商店', { matchLore: false }), -1);
  assert.equal(findMatchingSlot(slots, '签到', { slotFrom: 2 }), -1, '槽位范围限定');
  assert.equal(findMatchingSlot(slots, ''), -1);
  assert.equal(slotText(null), '');
});

// ===== entityName =====

test('entityName：洗码 / 组件展平（含 1.20.3+ NBT 形态）', () => {
  assert.equal(stripMcCodes('§u庄§j稼§x汉'), '庄稼汉');
  assert.equal(flattenChatComponent('plain'), 'plain');
  assert.equal(flattenChatComponent({ text: 'a', extra: [{ text: 'b' }, 'c'] }), 'abc');
  assert.equal(flattenChatComponent({ type: 'compound', value: { text: { type: 'string', value: '§c魔王' } } }), '§c魔王');
});

test('entityName：显示名解析优先级与回退', () => {
  assert.equal(entityDisplayName({ metadata: { 2: '§6金币猪' } }), '金币猪', 'metadata 字符串名牌');
  assert.equal(entityDisplayName({ metadata: { 2: '{"text":"§b传送使者"}' } }), '传送使者', 'JSON 字符串名牌应正确解析而非残余键值');
  assert.equal(entityDisplayName({ metadata: { 2: { text: '§bBoss', extra: ['·一阶'] } } }), 'Boss·一阶', 'metadata 组件名牌');
  assert.equal(entityDisplayName({ name: 'zombie' }), 'zombie', '回退类型名');
  assert.equal(entityDisplayName(null, 'unknown'), 'unknown', '空实体回退 fallback');
});

test('entityName：extractCustomEntityName 不回退实体类型名且支持 text_display', () => {
  assert.equal(extractCustomEntityName({ name: 'armor_stand' }), '', '无名盔甲架不返回 armor_stand');
  assert.equal(extractCustomEntityName({ name: 'zombie' }), '', '普通僵尸无名牌返回空');
  assert.equal(extractCustomEntityName({ name: 'player', customName: 'CIT-a1b2c3' }), '', '过滤 Citizens 占位名');
  assert.equal(
    extractCustomEntityName({ name: 'text_display', metadata: { 23: '{"text":"§e活动商人"}' } }),
    '活动商人',
    '1.19.4+ text_display metadata[23]',
  );
  assert.equal(
    extractCustomEntityName({ name: 'zombie', metadata: { 2: { text: '§c守卫', extra: [{ text: ' Lv.5' }] } } }),
    '守卫 Lv.5',
  );
});

test('entityName：盔甲架判定与全息名牌联想（多匹配取最近）', () => {
  assert.equal(isArmorStand({ name: 'armor_stand' }), true);
  assert.equal(isArmorStand({ name: 'armorstand' }), true);
  assert.equal(isArmorStand({ name: 'zombie' }), false);
  const stands = [
    { pos: { x: 11.2, y: 66, z: 10 }, name: '远处NPC' },
    { pos: { x: 10.1, y: 66.2, z: 10 }, name: '精英怪' },
  ];
  assert.equal(hologramNameFor({ position: { x: 10.0, y: 64.0, z: 10 }, height: 1.8 }, stands), '精英怪', '多个全息命中时取水平最近者');
  assert.equal(hologramNameFor({ position: { x: 20, y: 64, z: 20 } }, stands), null, '距离外不命中');
});

// ===== botProxy =====

test('botProxy：Windows 记事本带 UTF-8 BOM 的 proxies.json 可正常解析', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stevedeck-proxy-bom-'));
  const prevDir = process.env.MCBOT_DATA_DIR;
  try {
    process.env.MCBOT_DATA_DIR = tmpDir;
    const payload = {
      'bot-1': { type: 'socks5', host: '127.0.0.1', port: 1080 },
    };
    fs.writeFileSync(path.join(tmpDir, 'proxies.json'), `\uFEFF${JSON.stringify(payload)}`, 'utf8');
    const { loadBotProxy } = require('../dist/utils/botProxy.js');
    const res = loadBotProxy('bot-1');
    assert.equal(res.host, '127.0.0.1');
    assert.equal(res.port, 1080);
  } finally {
    if (prevDir === undefined) delete process.env.MCBOT_DATA_DIR;
    else process.env.MCBOT_DATA_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ===== connectionInfo (Android SELinux fallback) =====

test('connectionInfo：os.networkInterfaces 抛错时安全回退到 127.0.0.1', () => {
  const os = require('node:os');
  const orig = os.networkInterfaces;
  try {
    os.networkInterfaces = () => {
      throw new Error('EACCES: SELinux netlink blocked');
    };
    const { listAddresses } = require('../dist/net/connectionInfo.js');
    const addrs = listAddresses();
    assert.deepEqual(addrs, ['127.0.0.1']);
  } finally {
    os.networkInterfaces = orig;
  }
});
