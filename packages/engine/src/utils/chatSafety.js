// 聊天/命令安全过滤：Socket 与脚本引擎共用
const BLOCKED_COMMANDS = [
    '/op ', '/deop ', '/stop', '/ban ', '/ban-ip ', '/pardon ',
    '/whitelist ', '/kick ', '/gamemode ', '/give ', '/tp ',
    '/teleport ', '/kill ', '/setblock ', '/fill ', '/clone ',
    '/execute ', '/function ', '/reload', '/save-all', '/save-off',
    '/save-on', '/spreadplayers ', '/summon ', '/weather ',
    '/worldborder ', '/difficulty ', '/gamerule ', '/defaultgamemode ',
    '/seed', '/publish', '/debug ',
    // 常见权限插件的提权命令（LuckPerms / PermissionsEx / GroupManager）——同属提权面，纳入黑名单(API-2)
    '/lp ', '/luckperms ', '/pex ', '/permissionsex ', '/manuadd ', '/manuaddp '
];

const ALLOWED_PREFIXES = [
    '/login', '/register', '/l ', '/r ', '/msg ', '/tell ', '/w ',
    '/reply ', '/tpa ', '/tpaccept', '/tpdeny', '/home', '/spawn',
    '/warp', '/pay ', '/money', '/bal', '/shop', '/menu', '/help'
];

function isChatBlocked(msg) {
    if (!msg || typeof msg !== 'string') return true;
    if (msg.length > 256) return true;
    // 注入防护(API-2)：换行/回车/控制字符（含 DEL 0x7F）可在一条 chat 里夹带第二行命令（如 "hello\n/op me"），一律拒绝。
    // 用 charCode 逐字符判断而非内嵌控制字符的正则，避免源码里出现裸控制字节。
    for (let i = 0; i < msg.length; i++) {
        const code = msg.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return true; // \n \r \t / DEL 及其它 C0 控制字符
    }
    const lower = msg.toLowerCase().trim();
    if (lower.startsWith('/')) {
        if (ALLOWED_PREFIXES.some((p) => lower.startsWith(p))) return false;
        // 归一化(API-2)：剥掉命名空间前缀（/minecraft:gamemode → /gamemode）后再比对黑名单，防绕过。
        // 注意：未知 / 命令仍默认放行——RPG 服大量自定义命令(/job /skill 等)需可用；这里只拦已知危险命令，
        // 不做白名单(default-deny)以免误伤通用场景；危险面靠黑名单 + 去命名空间 + 去注入覆盖。
        // 前缀字符集含 - 和 .（Bukkit 插件 fallback 前缀如 /multiverse-core:tp），漏掉即被绕过。
        // 精确按命令词边界匹配（等于 c 或以 "c " 开头），避免 /ban 误杀 /bank、/op 误杀 /openmenu、/tp 误杀 /tpahere。
        const norm = lower.replace(/^\/[a-z0-9_.-]+:/, '/');
        return BLOCKED_COMMANDS.some((cmd) => {
            const c = cmd.trim();
            const withSpace = `${c} `;
            return lower === c || lower.startsWith(withSpace) || norm === c || norm.startsWith(withSpace);
        });
    }
    return false;
}

const AUTH_CHAT_BROADCAST_VERBS = new Set([
    'say', 'me', 'msg', 'tell', 'w', 'whisper', 'r', 'reply',
    'broadcast', 'bc', 'shout', 'g', 'global', 'all', 'ac',
    'helpop', 'mail', 'emsg', 'etell', 'ewhisper', 'minecraft:me',
    'minecraft:msg', 'minecraft:tell', 'minecraft:w', 'minecraft:say',
]);

/** 校验自动登录/注册指令模板，防止漏写斜杠或通过广播命令把密码发到公屏。 */
function validateAuthCommandTemplate(raw) {
    if (raw === undefined || raw === null) return { ok: true, template: '' };
    if (typeof raw !== 'string') return { ok: false, error: '认证指令模板类型无效' };
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, template: '' };
    if (trimmed.length > 200) return { ok: false, error: '认证指令模板过长(>200)' };
    for (let i = 0; i < trimmed.length; i++) {
        const code = trimmed.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return { ok: false, error: '认证指令模板包含非法控制字符' };
    }
    if (!trimmed.startsWith('/')) {
        return { ok: false, error: '登录/注册指令必须以 / 开头，防止把密码发送到公共聊天' };
    }
    const m = /^\/([a-z0-9:_-]+)/i.exec(trimmed);
    if (!m) return { ok: false, error: '登录/注册指令格式无效' };
    const verb = m[1].toLowerCase();
    const shortVerb = verb.includes(':') ? verb.split(':').pop() : verb;
    if (AUTH_CHAT_BROADCAST_VERBS.has(verb) || AUTH_CHAT_BROADCAST_VERBS.has(shortVerb)) {
        return { ok: false, error: `禁止使用聊天/私聊命令 /${shortVerb} 作为登录凭据指令` };
    }
    const probe = trimmed
        .replace(/\{username\}/g, () => 'TestUser')
        .replace(/\{password\}/g, () => 'TestPass123');
    if (isChatBlocked(probe)) {
        return { ok: false, error: '认证指令模板被安全策略拦截' };
    }
    return { ok: true, template: trimmed };
}

module.exports = { isChatBlocked, validateAuthCommandTemplate, BLOCKED_COMMANDS, ALLOWED_PREFIXES };
