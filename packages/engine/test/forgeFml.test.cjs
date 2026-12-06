/* FML 编解码单测：ModList 声明是 Forge 服登录的命门，编错一个字节就被服务器踢。 */
const test = require('node:test');
const assert = require('node:assert');
const { fml } = require('../src/instance/forge.js');
const { isVersionMismatchKick } = require('../src/utils/reconnectPolicy.js');

test('vInt: LEB128 单字节与多字节编码', () => {
  assert.deepEqual([...fml.vInt(0)], [0]);
  assert.deepEqual([...fml.vInt(1)], [1]);
  assert.deepEqual([...fml.vInt(127)], [0x7f]);
  assert.deepEqual([...fml.vInt(128)], [0x80, 0x01]);
  assert.deepEqual([...fml.vInt(300)], [0xac, 0x02]);
});

test('vStr: varint 长度前缀 + UTF-8（中文多字节按字节数计）', () => {
  const b = fml.vStr('mod');
  assert.equal(b[0], 3);
  assert.equal(b.toString('utf8', 1), 'mod');
  const cn = fml.vStr('龙核');
  assert.equal(cn[0], Buffer.byteLength('龙核', 'utf8')); // 6
});

test('buildModList ↔ parseModList 往返一致', () => {
  const mods = [
    { modid: 'dragoncore', version: '1.12.2-2.15' },
    { modid: 'forge', version: '14.23.5.2860' },
    { id: 'legacy_id_field', version: '' }, // 兼容 id 字段名
  ];
  const buf = fml.buildModList(mods);
  assert.equal(buf[0], 0x02); // ModList 判别符
  assert.deepEqual(fml.parseModList(buf), [
    'dragoncore@1.12.2-2.15',
    'forge@14.23.5.2860',
    'legacy_id_field@',
  ]);
});

test('buildModList: 空列表 = 判别符 + 数量 0', () => {
  const buf = fml.buildModList([]);
  assert.deepEqual([...buf], [0x02, 0]);
  assert.deepEqual(fml.parseModList(buf), []);
});

test('parseForgePing: 1.7–1.12 FML 响应自动识别并提取模组表', () => {
  const res = fml.parseForgePing({
    version: { name: '1.12.2', protocol: 340 },
    modinfo: {
      type: 'FML',
      modList: [
        { modid: 'minecraft', version: '1.12.2' },
        { modid: 'forge', version: '14.23.5.2860' },
        { modid: 'dragoncore', version: '2.6.2' },
      ],
    },
  });
  assert.equal(res.isForge, true);
  assert.equal(res.fmlVersion, 1);
  assert.equal(res.mods.length, 3);
  assert.deepEqual(res.mods[2], { modid: 'dragoncore', version: '2.6.2' });

  // 隐藏模组表但明确宣告 FML 类型：仍识别为 Forge
  const emptyFml = fml.parseForgePing({ modinfo: { type: 'FML', modList: [] } });
  assert.equal(emptyFml.isForge, true);
  assert.deepEqual(emptyFml.mods, []);
});

test('parseForgePing: 原版 / VANILLA 代理 / 1.13+ forgeData 不误切 FML1', () => {
  // 纯原版 / Spigot / Paper
  assert.deepEqual(
    fml.parseForgePing({ version: { name: 'Paper 1.20.4', protocol: 765 } }),
    { isForge: false, fmlVersion: 0, mods: [] },
  );
  // 代理服宣告 VANILLA
  assert.deepEqual(
    fml.parseForgePing({ modinfo: { type: 'VANILLA', modList: [] } }),
    { isForge: false, fmlVersion: 0, mods: [] },
  );
  // 1.13+ Forge（FML2）：保留 mods 但不盲目走 FML1 握手，避免连坏兼容原版的 1.13+ 模组服
  const fml2 = fml.parseForgePing({
    forgeData: {
      fmlNetworkVersion: 2,
      mods: [{ modId: 'minecraft', modmarker: '1.20.1' }, { modId: 'forge', modmarker: '47.2.0' }],
    },
  });
  assert.equal(fml2.isForge, false);
  assert.equal(fml2.fmlVersion, 2);
  assert.equal(fml2.mods.length, 2);

  // 空/非法输入
  assert.deepEqual(fml.parseForgePing(null), { isForge: false, fmlVersion: 0, mods: [] });
});

test('parseModList: 畸形/截断/超大数量封包安全抛错不卡死', () => {
  assert.throws(() => fml.parseModList(Buffer.from([0x02])), /truncated/);
  // 无限续位 varint（连续 0x80）
  assert.throws(() => fml.parseModList(Buffer.from([0x02, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80])), /varint too big/);
  // 超大 mod 数量（cnt = 10000 > 4096）
  assert.throws(() => fml.parseModList(Buffer.concat([Buffer.from([0x02]), fml.vInt(10000)])), /too large/);
  // 字符串长度越界
  assert.throws(() => fml.parseModList(Buffer.from([0x02, 0x01, 0x10, 0x61, 0x62])), /truncated modid/);
});

test('detectPingVersion: 从 SLP 响应精准识别受支持的 MC 版本以省去二次 ping', () => {
  assert.equal(fml.detectPingVersion({ version: { name: '1.12.2', protocol: 340 } }), '1.12.2');
  assert.equal(fml.detectPingVersion({ version: { name: 'Paper 1.20.4', protocol: 765 } }), '1.20.4');
  // proto=47 首位是 1.8.9，但支持表里是 1.8.8，应遍历命中 1.8.8
  assert.equal(fml.detectPingVersion({ version: { name: 'Spigot 1.8.9', protocol: 47 } }), '1.8.8');
  assert.equal(fml.detectPingVersion({ version: { name: 'Unknown', protocol: 999999 } }), undefined);
  assert.equal(fml.detectPingVersion(null), undefined);
});

test('detectPingVersion: protocol=-1 时从 modinfo / forgeData / 带色码文本 / MOTD 提取版本', () => {
  assert.equal(
    fml.detectPingVersion({
      version: { name: '§c未知协议', protocol: -1 },
      modinfo: { type: 'FML', modList: [{ modid: 'minecraft', version: '1.12.2' }] },
    }),
    '1.12.2',
  );
  assert.equal(
    fml.detectPingVersion({
      version: { name: '§c未知协议', protocol: -1 },
      modinfo: { type: 'FML', modList: [{ modid: 'forge', version: '14.23.5.2860' }] },
    }),
    '1.12.2',
  );
  assert.equal(
    fml.detectPingVersion({
      version: { name: '§a星域 1.12.x', protocol: -1 },
    }),
    '1.12.2',
  );
  assert.equal(
    fml.detectPingVersion({
      version: { name: '§c自定义名', protocol: -1 },
      description: { text: '欢迎来到 1.16.4 生存服' },
    }),
    '1.16.5',
  );
  assert.equal(
    fml.detectPingVersion({
      version: { name: 'Custom', protocol: -1 },
      forgeData: { fmlNetworkVersion: 2, mods: [{ modId: 'minecraft', modmarker: '1.20.1' }] },
    }),
    '1.20.1',
  );
  assert.equal(
    fml.detectPingVersion({
      version: { name: '1.7.10', protocol: -1 },
    }),
    '1.7',
  );
});

test('resolveVersionFromText & isVersionMismatchKick: 从中英文踢出理由提取版本与匹配策略', () => {
  assert.equal(fml.resolveVersionFromText('Outdated client! Please use 1.12.2'), '1.12.2');
  assert.equal(fml.resolveVersionFromText('客户端版本过旧，请使用 1.8.9 进入'), '1.8.8');
  assert.equal(isVersionMismatchKick('§cOutdated client! Please use 1.12.2'), true);
  assert.equal(isVersionMismatchKick('客户端版本过旧，请使用 1.8.9 进入'), true);
  assert.equal(isVersionMismatchKick('You are banned from this server'), false);
});
