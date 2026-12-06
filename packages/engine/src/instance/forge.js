// Forge/FML 模组服支持（从 BotInstance.js 抽出）：
// 1) parseForgePing / probeForgeServer：连接前 ping 探测服务器是否为 Forge/FML 并提取模组表（正确 modid+version），
//    用于自动识别模组服与 FML 握手声明，无需用户手动开关或手填模组。
// 2) installFmlHandshake：FML1 握手状态机（1.7–1.12），把裸客户端伪装成 Forge 客户端。
// 编解码与 ping 解析为可导出纯函数，有单测。
const path = require('path');
const logger = require('../utils/logger');
const { installForgeWorld } = require('./forgeWorld');

// pnpm 下引擎不能直接 require 传递依赖；借 mineflayer 的解析路径拿到 minecraft-protocol（用其 ping 探测 Forge 模组表）。
let _mcp = null;
function getMcp() {
    if (_mcp !== null) return _mcp || null;
    try {
        const mfDir = path.dirname(require.resolve('mineflayer'));
        _mcp = require(require.resolve('minecraft-protocol', { paths: [mfDir] }));
    } catch (_e) { _mcp = false; }
    return _mcp || null;
}

// ===== FML 编解码（纯函数） =====
/** 无符号 LEB128 varint 编码。 */
function vInt(n) { const o = []; do { let b = n & 0x7f; n = n >>> 7; if (n) b |= 0x80; o.push(b); } while (n); return Buffer.from(o); }
/** varint 长度前缀 + UTF-8 字符串。 */
function vStr(s) { const b = Buffer.from(String(s), 'utf8'); return Buffer.concat([vInt(b.length), b]); }
/** ClientHello 之后的 ModList 包（判别符 0x02）：声明客户端「拥有」的模组列表。 */
function buildModList(mods) {
    const parts = [Buffer.from([0x02]), vInt(mods.length)];
    for (const m of mods) { parts.push(vStr(m.modid || m.id || '')); parts.push(vStr(m.version || '')); }
    return Buffer.concat(parts);
}
/** 解析服务器 ModList 包（同 0x02 布局），返回 ["modid@version", ...]；严格边界校验防畸形包卡死/OOM。 */
function parseModList(data) {
    if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) {
        throw new Error('invalid ModList payload');
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const len = buf.length;
    if (len < 2) throw new Error('truncated ModList payload');
    let off = 1;
    const rdV = () => {
        let v = 0;
        let s = 0;
        let b = 0;
        do {
            if (off >= len) throw new Error('truncated varint');
            if (s > 28) throw new Error('varint too big');
            b = buf[off++];
            v |= (b & 0x7f) << s;
            s += 7;
        } while (b & 0x80);
        return v >>> 0;
    };
    const cnt = rdV();
    if (cnt > 4096) throw new Error(`ModList count too large: ${cnt}`);
    const names = [];
    for (let i = 0; i < cnt; i++) {
        const nl = rdV();
        if (off + nl > len) throw new Error('truncated modid');
        const nm = buf.toString('utf8', off, off + nl);
        off += nl;
        const vl = rdV();
        if (off + vl > len) throw new Error('truncated mod version');
        const ver = buf.toString('utf8', off, off + vl);
        off += vl;
        names.push(`${nm}@${ver}`);
    }
    return names;
}

function getSupportedVersions() {
    const mc = getMcp();
    return Array.isArray(mc?.supportedVersions) ? mc.supportedVersions : [];
}

/** 将候选 MC 版本串（含 1.8.9 / 1.16.4 / 1.7.10 / 1.12.x 等非精确值）收敛到 minecraft-protocol 明确支持的版本。 */
function resolveSupportedVersion(rawVer, minecraftData, supportedList) {
    const v = String(rawVer || '').trim();
    if (!v) return undefined;
    const supported = Array.isArray(supportedList) ? supportedList : getSupportedVersions();
    const supportedSet = new Set(supported);

    if (supportedSet.size === 0) {
        return /\.[xX*]$/.test(v) ? undefined : v;
    }
    if (supportedSet.has(v)) return v;

    try {
        const md = minecraftData || require('minecraft-data');
        const info = md.versionsByMinecraftVersion?.pc?.[v];
        if (info) {
            if (typeof info.version === 'number') {
                const siblings = md.postNettyVersionsByProtocolVersion?.pc?.[info.version] || [];
                for (const s of siblings) {
                    if (s?.minecraftVersion && supportedSet.has(s.minecraftVersion)) {
                        return s.minecraftVersion;
                    }
                }
            }
            if (info.majorVersion) {
                if (supportedSet.has(info.majorVersion)) return info.majorVersion;
                const byMaj = pickHighestSupportedMajor(info.majorVersion, supported);
                if (byMaj) return byMaj;
            }
        }
    } catch (_e) { /* ignore */ }

    const m = v.match(/^(1\.\d+)(?:\.(?:\d+|x|X|\*))?$/);
    if (m) {
        return pickHighestSupportedMajor(m[1], supported);
    }
    return undefined;
}

function pickHighestSupportedMajor(majorPrefix, supported) {
    const matches = supported.filter((sv) => sv === majorPrefix || sv.startsWith(`${majorPrefix}.`));
    if (matches.length === 0) return undefined;
    matches.sort((a, b) => {
        const pa = Number(a.split('.')[2] ?? 0);
        const pb = Number(b.split('.')[2] ?? 0);
        return pb - pa;
    });
    return matches[0];
}

/** 从带颜色码的文本（version.name / MOTD / 踢出理由）提取 MC 版本并映射到受支持版本。 */
function resolveVersionFromText(text, minecraftData, supportedList) {
    if (!text) return undefined;
    const cleaned = String(text)
        .replace(/\u00a7./gi, ' ')
        .replace(/&[0-9a-fk-or]/gi, ' ');
    const re = /(?:^|[^\d.])(1\.(?:7|8|9|1\d|2\d)(?:\.(?:\d+|x|X|\*))?)(?![\d.])/g;
    const exactHits = [];
    const wildcardHits = [];
    let m;
    while ((m = re.exec(cleaned)) !== null) {
        const token = m[1];
        const resolved = resolveSupportedVersion(token, minecraftData, supportedList);
        if (!resolved) continue;
        if (/^1\.\d+\.\d+$/.test(token)) exactHits.push(resolved);
        else wildcardHits.push(resolved);
    }
    if (exactHits.length > 0) return exactHits[0];
    if (wildcardHits.length > 0) return wildcardHits[wildcardHits.length - 1];
    return undefined;
}

/** 展平 SLP description（字符串或 JSON 聊天组件）为纯文本，用于提取标注的版本号。 */
function extractDescriptionText(desc) {
    if (!desc) return '';
    if (typeof desc === 'string') return desc;
    if (typeof desc !== 'object') return '';
    try {
        let out = typeof desc.text === 'string' ? desc.text : '';
        if (Array.isArray(desc.extra)) {
            out += ` ${desc.extra.map((item) => extractDescriptionText(item)).join(' ')}`;
        }
        return out.trim();
    } catch (_e) {
        return '';
    }
}

const FML1_FORGE_PREFIX_TO_MC = [
    ['14.23.', '1.12.2'],
    ['14.22.', '1.12.1'],
    ['14.21.', '1.12'],
    ['13.20.', '1.11.2'],
    ['12.18.', '1.10.2'],
    ['12.17.', '1.9.4'],
    ['11.15.', '1.8.8'],
    ['11.14.', '1.8.8'],
    ['10.13.', '1.7.10'],
];
const MCP_VER_TO_MC = { '9.42': '1.12.2', '9.19': '1.8.8', '9.05': '1.7.10' };
const FML2_FORGE_PREFIX_TO_MC = [
    ['47.', '1.20.1'],
    ['43.', '1.19.2'],
    ['40.', '1.18.2'],
    ['36.', '1.16.5'],
    ['31.', '1.15.2'],
    ['28.', '1.14.4'],
];

/** 从 Forge/FML 模组列表推算 MC 本体版本（当服端把 protocol 改成 -1 时依然准确）。 */
function detectVersionFromMods(res, minecraftData, supportedList) {
    const fml1 = Array.isArray(res?.modinfo?.modList) ? res.modinfo.modList : null;
    if (fml1 && fml1.length > 0) {
        for (const m of fml1) {
            const id = String(m?.modid || m?.id || '').toLowerCase();
            if (id === 'minecraft') {
                const v = resolveSupportedVersion(m?.version, minecraftData, supportedList);
                if (v) return v;
            }
        }
        for (const m of fml1) {
            const id = String(m?.modid || m?.id || '').toLowerCase();
            const mv = String(m?.version || '').trim();
            if (id === 'forge') {
                const hit = FML1_FORGE_PREFIX_TO_MC.find(([pre]) => mv.startsWith(pre));
                if (hit) {
                    const v = resolveSupportedVersion(hit[1], minecraftData, supportedList);
                    if (v) return v;
                }
            }
            if (id === 'mcp' && MCP_VER_TO_MC[mv]) {
                const v = resolveSupportedVersion(MCP_VER_TO_MC[mv], minecraftData, supportedList);
                if (v) return v;
            }
        }
        for (const m of fml1) {
            const v = resolveVersionFromText(m?.version, minecraftData, supportedList);
            if (v) return v;
        }
    }

    const fml2 = Array.isArray(res?.forgeData?.mods) ? res.forgeData.mods : null;
    if (fml2 && fml2.length > 0) {
        for (const m of fml2) {
            const id = String(m?.modId || m?.modid || '').toLowerCase();
            if (id === 'minecraft') {
                const v = resolveSupportedVersion(m?.modmarker || m?.version, minecraftData, supportedList);
                if (v) return v;
            }
        }
        for (const m of fml2) {
            const id = String(m?.modId || m?.modid || '').toLowerCase();
            const mv = String(m?.modmarker || m?.version || '').trim();
            if (id === 'forge') {
                const hit = FML2_FORGE_PREFIX_TO_MC.find(([pre]) => mv.startsWith(pre));
                if (hit) {
                    const v = resolveSupportedVersion(hit[1], minecraftData, supportedList);
                    if (v) return v;
                }
            }
        }
        for (const m of fml2) {
            const v = resolveVersionFromText(m?.modmarker || m?.version, minecraftData, supportedList);
            if (v) return v;
        }
    }
    return undefined;
}

/**
 * 从 SLP ping 响应解析 mineflayer / minecraft-protocol 支持的版本号。
 * 当服务器将 version.protocol 设为 -1 或非标准值时，会依次从 modinfo/forgeData、version.name、MOTD 中提取版本，
 * 避免交给 minecraft-protocol autoVersion 触发 Unsupported protocol version '-1'。
 */
function detectPingVersion(res) {
    if (!res || typeof res !== 'object') return undefined;
    try {
        const minecraftData = require('minecraft-data');
        const supported = getSupportedVersions();
        const supportedSet = new Set(supported);

        const proto = res.version?.protocol;
        if (typeof proto === 'number' && proto > 0) {
            const byProto = minecraftData.postNettyVersionsByProtocolVersion?.pc?.[proto] || [];
            for (const c of byProto) {
                const ver = resolveSupportedVersion(c?.minecraftVersion, minecraftData, supported);
                if (ver && (supportedSet.size === 0 || supportedSet.has(ver))) return ver;
            }
        }

        const fromMods = detectVersionFromMods(res, minecraftData, supported);
        if (fromMods) return fromMods;

        const fromName = resolveVersionFromText(res.version?.name, minecraftData, supported);
        if (fromName) return fromName;

        const fromDesc = resolveVersionFromText(extractDescriptionText(res.description), minecraftData, supported);
        if (fromDesc) return fromDesc;
    } catch (_e) { /* ignore */ }
    return undefined;
}

/**
 * 解析服务器 SLP ping 响应，判断是否为 Forge/FML1 服务器并提取模组表。
 * - 1.7–1.12 FML1：`res.modinfo`（type 含 FML/Forge 且非 VANILLA，或 modList 非空）→ `{ isForge: true, fmlVersion: 1, mods }`
 * - 1.13+ Forge：`res.forgeData`（FML2/3）→ `{ isForge: false, fmlVersion: 2|3, mods }`
 *   （当前握手状态机为 FML1，1.13+ 默认先按原版直连，避免把兼容原版的 1.13+ Forge/Arclight/Mohist 服连坏；若确实被 Forge 踢出，再由踢出回退兜底）
 * - 原版/Spigot/Paper/VANILLA 代理：`{ isForge: false, fmlVersion: 0, mods: [] }`
 */
function parseForgePing(res) {
    if (!res || typeof res !== 'object') {
        return { isForge: false, fmlVersion: 0, mods: [] };
    }
    if (res.modinfo && typeof res.modinfo === 'object') {
        const type = typeof res.modinfo.type === 'string' ? res.modinfo.type.trim().toUpperCase() : '';
        const rawList = Array.isArray(res.modinfo.modList) ? res.modinfo.modList : [];
        const mods = rawList
            .filter((m) => m && (m.modid || m.id))
            .map((m) => ({ modid: String(m.modid || m.id), version: String(m.version || '') }));
        const isFmlType = type !== '' && type !== 'VANILLA' && (type.includes('FML') || type.includes('FORGE'));
        if (isFmlType || mods.length > 0) {
            return { isForge: true, fmlVersion: 1, mods };
        }
        return { isForge: false, fmlVersion: 0, mods: [] };
    }
    if (res.forgeData && typeof res.forgeData === 'object') {
        const rawList = Array.isArray(res.forgeData.mods) ? res.forgeData.mods : [];
        const mods = rawList
            .filter((m) => m && (m.modId || m.modid))
            .map((m) => ({ modid: String(m.modId || m.modid), version: String(m.modmarker || m.version || '') }));
        const fmlVersion = Number(res.forgeData.fmlNetworkVersion) || 2;
        return { isForge: false, fmlVersion, mods };
    }
    return { isForge: false, fmlVersion: 0, mods: [] };
}

module.exports.fml = { vInt, vStr, buildModList, parseModList, parseForgePing, detectPingVersion, resolveVersionFromText };

// ===== BotInstance mixin =====
module.exports.mixin = {
    // 连接前快速 SLP ping 探测服务器是否为 Forge/FML 并提取模组表；ping 失败/超时返回 null（不误判也不阻塞连接）。
    probeForgeServer() {
        return new Promise((resolve) => {
            let done = false;
            let timer = null;
            const finish = (v) => {
                if (done) return;
                done = true;
                if (timer) { clearTimeout(timer); timer = null; }
                resolve(v);
            };
            const mc = getMcp();
            if (!mc || typeof mc.ping !== 'function') return finish(null);
            const wantVersion = this.config.version && this.config.version !== 'auto' ? this.config.version : undefined;
            const baseOpts = {
                host: this.config.host,
                port: this.config.port || 25565,
                closeTimeout: 4000,
                noPongTimeout: 1000,
                ...require('../utils/botProxy').proxyOptions(this._connectionProxy, this.config, () => !done),
            };
            const runPing = (withVersion) => {
                const opts = withVersion && wantVersion ? { ...baseOpts, version: wantVersion } : { ...baseOpts };
                const pingRequest = mc.ping(opts, (err, res) => {
                    if (err || !res) return finish(null);
                    const parsed = parseForgePing(res);
                    const detectedVersion = detectPingVersion(res);
                    const pingMeta = {};
                    if (detectedVersion) pingMeta.detectedVersion = detectedVersion;
                    if (typeof res.version?.name === 'string' && res.version.name) pingMeta.pingVersionName = res.version.name;
                    if (typeof res.version?.protocol === 'number') pingMeta.pingProtocol = res.version.protocol;
                    finish(Object.keys(pingMeta).length ? { ...parsed, ...pingMeta } : parsed);
                });
                pingRequest?.catch?.(() => {});
            };
            try {
                timer = setTimeout(() => finish(null), 5000); // 超时兜底
                timer.unref?.();
                try {
                    runPing(true);
                } catch (_verErr) {
                    // 用户填了 minecraft-data 不认识的版本串时回退默认协议版本再 ping
                    if (wantVersion) runPing(false);
                    else finish(null);
                }
            } catch (_e) { finish(null); }
        });
    },

    // 兼容旧调用：仅返回探测到的模组表（无则 null）。
    async pingForgeMods() {
        const probe = await this.probeForgeServer();
        return probe?.mods?.length ? probe.mods : null;
    },

    // Forge/FML 模组服（龙核 DragonCore 等）：在握手 serverHost 后附加 \0FML\0 标记，
    // 让服务器把我们当 Forge 客户端，否则登录阶段直接被 "requires FML/Forge" 踢。
    // 并监听 FML|HS 握手消息，走完 FML1 状态机。
    installFmlHandshake(client) {
        require('../modules/vex_menu_observer').attachVexMenuObserver(this, client);
        installForgeWorld(this.bot, (message) => {
            logger.info(`[${this.config.username}] ${message}`);
            this.uiLog(message);
        });
        client.tagHost = '\0FML\0';
        logger.info(`[${this.config.username}] 已启用 Forge 模式（FML 握手）`);
        this.uiLog('已启用 Forge 模式（FML 握手）');

        // FML1 握手状态机（1.7–1.12）。判别符为有符号字节：
        //   ServerHello=0 / ClientHello=1 / ModList=2 / RegistryData=3 / HandshakeAck=-1 / HandshakeReset=-2
        // Ack 的 phase：WAITINGSERVERDATA=2 / WAITINGSERVERCOMPLETE=3 / PENDINGCOMPLETE=4 / COMPLETE=5 / START=1
        const writeFML = (buf) => { try { client.write('custom_payload', { channel: 'FML|HS', data: buf }); } catch (_e) { /* ignore */ } };
        const ack = (phase) => writeFML(Buffer.from([0xFF, phase]));
        const forgeMods = Array.isArray(this._forgeMods) ? this._forgeMods : (Array.isArray(this.config.settings?.forgeMods) ? this.config.settings.forgeMods : []);
        const epoch = this._epoch;
        let regTimer = null;
        const clearRegTimer = () => {
            if (regTimer) {
                clearTimeout(regTimer);
                regTimer = null;
            }
        };
        this.cleanupHooks = this.cleanupHooks || [];
        this.cleanupHooks.push(clearRegTimer);
        client.on('custom_payload', (p) => {
            if (p?.channel !== 'FML|HS' || !p.data || !p.data.length) return;
            const disc = p.data.readInt8(0);
            if (disc === 0) { // ServerHello → REGISTER + ClientHello + ModList + Ack(2)
                const fmlProto = p.data.length > 1 ? p.data[1] : 2;
                const profile = require('../modules/dragoncore/profiles').getProfile(this.config);
                const menuChannels = profile ? (profile.vexVersion ? ['VexView', 'dragoncore:main'] : ['dragoncore:main']) : [];
                try { client.write('custom_payload', { channel: 'REGISTER', data: Buffer.from(['FML|HS', 'FML', 'FML|MP', 'FORGE', ...menuChannels].join('\0'), 'utf8') }); } catch (_e) { /* ignore */ }
                writeFML(Buffer.from([0x01, fmlProto])); // ClientHello
                writeFML(buildModList(forgeMods));       // ModList：声明拥有配置里的模组（空数组=不声明）
                ack(2);
                this.uiLog(`[FML] ServerHello(proto=${fmlProto}) → ClientHello/ModList(${forgeMods.length}个)/Ack(2)`);
            } else if (disc === 2) { // 服务器 ModList：解析出全部 modid（便于核对正确名字）
                try {
                    const names = parseModList(p.data);
                    logger.info(`[${this.config.username}] [FML] 服务器模组(${names.length}): ${names.join(', ')}`);
                    this.uiLog(`[FML] 服务器模组(${names.length}个)，详见引擎日志`);
                } catch (_e) { this.uiLog('[FML] 收到服务器 ModList（解析失败）'); }
            } else if (disc === 3) { // RegistryData：可能多条，防抖后 Ack(3)
                clearRegTimer();
                regTimer = setTimeout(() => {
                    regTimer = null;
                    if (this._epoch !== epoch || this.destroyed || this.bot?._client !== client) return;
                    ack(3);
                    this.uiLog('[FML] RegistryData 结束 → Ack(3)');
                }, 700);
            } else if (disc === -1) { // 服务器 HandshakeAck
                const phase = p.data.length > 1 ? p.data.readInt8(1) : 0;
                if (phase === 2) { ack(4); this.uiLog('[FML] 服务器Ack(2) → Ack(4)'); }
                else if (phase === 3) { ack(5); this.uiLog('[FML] 握手完成 → Ack(5) ✅'); }
            } else if (disc === -2) { // HandshakeReset
                ack(1);
            }
        });
    },
};
