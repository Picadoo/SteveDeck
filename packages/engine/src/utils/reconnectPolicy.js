// 重连策略：判断断开/踢出原因是否"不可恢复"（重连也没用，应停止并通知）
// 与 BotInstance 解耦，便于单测。误判也有重试次数兜底，故关键词求稳不求全。
// 需要 Forge/FML 客户端（模组服）：
// - 原版首次直连被这类原因踢出时，BotInstance 会自动切换 Forge 模式重连一次；
// - 开启 Forge 后仍被踢出则归入致命断开停止重连。
// 只匹配明确的拒绝语，不用裸 'forge'/'fml'（否则服务器名/欢迎语含 "forge" 会被误判）。
const FORGE_REQUIRED_PATTERNS = [
    'mods that require', 'forgemodloader', 'require fml', 'require forge',
    'requires fml', 'requires forge',
    'fml/forge to be installed', 'to be installed on the client',
    '需要安装 forge', '需要安装forge', '需要 forge', '需要forge',
    '请使用 forge', '请使用forge',
];

const FATAL_PATTERNS = [
    'banned', 'you are banned', 'ban for', '封禁', '封号', '已被封', '永久封',
    'blacklist', '黑名单',
    'outdated', 'incompatible', 'unsupported client', 'unsupported version',
    '版本不', '版本过', '版本错', '不支持的版本',
    ...FORGE_REQUIRED_PATTERNS,
];

// 「维护型」踢出：服务器维护重启时临时开白名单是最常见的挂机中断场景——维护结束后应该自己回来。
// 原先把 whitelist 归为永久致命，维护一结束 bot 也永不重连、必须人工点，与无人值守目标直接冲突。
// 现在降级为「超长间隔低频重试」（不消耗重试次数、不打扰性通知刷屏）。
const MAINTENANCE_PATTERNS = [
    'whitelist', 'white-list', 'white list', '白名单',
];

const VERSION_MISMATCH_PATTERNS = [
    'outdated', 'incompatible', 'unsupported client', 'unsupported version', 'unsupported protocol',
    '版本不', '版本过', '版本错', '不支持的版本', '请使用', '仅支持', 'still on',
];

function extractText(reason) {
    if (!reason) return '';
    if (typeof reason === 'string') return reason;
    try {
        if (typeof reason.toString === 'function') {
            const s = reason.toString();
            if (s && s !== '[object Object]') return s;
        }
        let out = reason.text || '';
        if (Array.isArray(reason.extra)) {
            out += reason.extra.map(e => (typeof e === 'string' ? e : (e?.text) || '')).join('');
        }
        return out || JSON.stringify(reason);
    } catch (_e) { return ''; }
}

function isFatalKick(reason) {
    const text = extractText(reason).toLowerCase().replace(/§./gi, '');
    if (!text) return false;
    return FATAL_PATTERNS.some(p => text.includes(p));
}

/** 需要 Forge/FML 客户端的踢出：原版直连命中时可自动切换 Forge 模式重连一次。 */
function isForgeRequiredKick(reason) {
    const text = extractText(reason).toLowerCase().replace(/§./gi, '');
    if (!text) return false;
    return FORGE_REQUIRED_PATTERNS.some(p => text.includes(p));
}

/** 维护型踢出（白名单类）：不停止重连，改为超长间隔低频重试。 */
function isMaintenanceKick(reason) {
    const text = extractText(reason).toLowerCase().replace(/§./gi, '');
    if (!text) return false;
    return MAINTENANCE_PATTERNS.some(p => text.includes(p));
}

/** 版本不匹配类踢出（含中英文版本提示）：auto 模式下可用于识别/切换候选版本重连。 */
function isVersionMismatchKick(reason) {
    const text = extractText(reason).toLowerCase().replace(/§./gi, '');
    if (!text) return false;
    return VERSION_MISMATCH_PATTERNS.some(p => text.includes(p));
}

module.exports = {
    isFatalKick, isForgeRequiredKick, isMaintenanceKick, isVersionMismatchKick, extractText,
    FATAL_PATTERNS, FORGE_REQUIRED_PATTERNS, MAINTENANCE_PATTERNS, VERSION_MISMATCH_PATTERNS,
};
