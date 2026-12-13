const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const logger = require('./utils/logger');
const { Recorder } = require('./modules/recorder');
const {
    resolveViewDistance,
    effectiveChunkRadius,
    disabledMineflayerPlugins,
    pruneDistantChunks,
    computeChunkPruneLimit,
    unloadAllChunks,
} = require('./utils/perfPolicy');
const { walkToGoal } = require('./utils/lightWalk');
const { attachIdlePhysics } = require('./instance/idlePhysics');
const { attachPacketFilter } = require('./utils/packetFilter');


class BotInstance {
    constructor(config, io, saveCallback, loadGlobalScripts) {
        this.config = config;
        this.io = io;
        this.bot = null;
        this.saveCallback = saveCallback;
        // 冷启动脚本预载用：全局脚本库加载器（由 botManager 注入）；缺省则回退旧路径
        this.loadGlobalScripts = typeof loadGlobalScripts === 'function' ? loadGlobalScripts : null;

        // ownerId 对应的 room 名，用于定向发送消息
        this._room = `user:${config.ownerId}`;

        // 1. 初始化默认配置：确保在模块加载前，这些对象已经存在防止空指针
        this.combatConfig = {
            enabled: false,
            range: 4.5,
            maxTargets: 2,
            antiKb: true,
            attackPlayers: false,
            attackMobs: true
        };
        this.fishingActive = false;

        // 保存的地点（软上限 200，防滥用；地点数据极小，正常使用无上限感）
        this.savedLocations = config.settings?.savedLocations || [];

        this.reconnectTimer = null;
        this.statusTimer = null;
        this.isExplicitlyQuitting = false;
        this.destroyed = false;        // stop()/deleteBot 后置位：init() 与延迟回调据此 bail，杜绝僵尸复活(CORE-1)
        this._epoch = 0;               // 连接世代：每次 init() +1，延迟回调比对防陈旧命中新会话(CORE-4)
        this._connEpoch = 0;           // 进服世代：每次成功 spawn +1，供 3D 视角识别断线重连
        this._worldEpoch = 0;

        // 消息缓冲防止刷屏
        this.msgBuffer = "";
        this.msgTimeout = null;

        // 新增: 定时器和清理钩子管理
        this.timers = [];  // 存储所有定时器ID
        this.cleanupHooks = [];  // 存储模块清理函数

        // 新增: 重连管理
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = config.settings?.maxReconnectAttempts ?? 0; // 0 = 无限（7×24 挂机默认；fatal 仍兜底）
        this.reconnectBackoff = 1;
        this.stableTimer = null;       // 连接稳定计时器（min-uptime，稳定后才重置计数）
        this._fatalReason = null;      // 不可恢复的断开原因（命中则停止重连）
        this._autoVersionOverride = null;
        this._triedAutoVersions = new Set();
        this._versionRetry = false;
        this._activeAutoVersion = null;
        this._versionErrorScheduled = false;
        this._hasSpawned = false;
        this._connectWatchdog = null;
        this._preSpawnErrTimer = null;
        this._lastRejoinAt = 0;
        this._recentDeathAt = 0;
        this._lastStatusSig = null;    // 状态推送去重签名（静止挂机时避免每 2s 空推）
        this._lastStatusEmitAt = 0;

        // 录制：把玩家操作录成脚本步骤（一切皆步骤，与手搓/AI 同构）
        this.recorder = new Recorder(this);

        // 身体协调软锁：某模块用东西(吃/喝/右键)时占用，到期前其它循环让位一拍。零优先级(见 auto_use)。
        this.bodyBusy = 0;

        // 自动化 GUI 操作栈：探查菜单 / 自动化任务打开窗口时压栈标注来源，供前端免弹窗提示。
        this._autoGuiStack = [];

        // 轻量地面寻路与静止区块收缩运行态
        this._lightWalkActive = false;
        this._activeLightWalk = null;
        this._chunkIdleSince = 0;
        this._chunkLastBlockKey = null;
        this._chunkRetentionShrunk = false;
        this._configuredViewDistance = undefined;
        this._appliedViewDistance = 4;
        this.spawnedAt = 0;
        this._lastDisconnectReason = null;
        this.onSessionEvent = null;

        this.init();
    }

    // 一次性定时器：触发后自动从 timers 摘除句柄再执行回调。
    // 直接 timers.push(setTimeout(...)) 的句柄触发后仍留在数组里直至 cleanup——
    // 每次死亡/重连/切图都累积一条失效句柄，长跑无界增长（E7）。
    pushOneShot(fn, ms) {
        const h = setTimeout(() => {
            const i = this.timers.indexOf(h);
            if (i >= 0) this.timers.splice(i, 1);
            fn();
        }, ms);
        this.timers.push(h);
        return h;
    }

    // 身体协调：当前是否有动作占用身体（用东西时为 true）。
    isBodyBusy() { return !!this._manualControlActive || Date.now() < (this.bodyBusy || 0); }
    // 占用身体 ms 毫秒（auto_use 执行一次「使用」时调用）。
    setBodyBusy(ms) { this.bodyBusy = Date.now() + (ms || 0); }

    // 推一条 per-bot 日志到前端「日志」tab（始终同步落入引擎后台缓冲，无前端连接时也不丢）：
    // 连接生命周期/重连/错误都走这里，避免打开页面前一段空白、不知道后台掉线重连过程。
    uiLog(msg, opts) {
        try {
            const payload = {
                user: this.config.username,
                ownerId: this.config.ownerId,
                msg,
                time: new Date().toLocaleTimeString(),
            };
            if (opts && typeof opts === 'object') {
                if (opts.level) payload.level = opts.level;
                if (opts.kind) payload.kind = opts.kind;
                if (opts.important) payload.important = true;
            }
            this.io.to(this._room).to('admin').emit('log', payload);
        } catch (_e) { /* ignore */ }
    }

    // 结构化关键事件（death/kick/offline/online）：推 Webhook 挂机通知。
    // 与 uiLog 分开——uiLog 是给「开着客户端的人」看的，这里是给「人不在」的场景推手机。
    notifyEvent(kind, message) {
        try {
            require('./notify/webhook').publishBotEvent({
                kind,
                botId: this.config.id,
                username: this.config.username,
                host: this.config.host,
                message,
            });
        } catch (_e) { /* 通知不可用不影响主流程 */ }
    }

    // 直接坐标包移动（模组服）：实现见 instance/rawMove.js；此 getter 是开关判定，留在核心。
    get rawMoveEnabled() { return !!this.config?.settings?.rawMove; }

    pickAutoFallbackVersion(useForge) {
        const list = useForge
            ? ['1.12.2', '1.8.8', '1.7', '1.10.2']
            : ['1.20.1', '1.12.2', '1.16.5', '1.20.4', '1.8.8'];
        const tried = this._triedAutoVersions || new Set();
        return list.find((v) => !tried.has(v)) || null;
    }

    async init() {
        this.cleanup();
        if (this.destroyed) return;    // 已被显式停止/删除：拒绝任何（含陈旧定时器触发的）复活(CORE-1)
        this.isExplicitlyQuitting = false;
        this._hasSpawned = false;
        this._versionErrorScheduled = false;
        const epoch = ++this._epoch;   // 本次连接世代，供下方延迟回调（自动登录等）比对
        const verLabel = !this.config.version || this.config.version === 'auto' ? '自动识别' : this.config.version;
        logger.info(`[${this.config.username}] 正在连接 ${this.config.host}:${this.config.port || 25565}（版本 ${verLabel}）`);
        this.uiLog(`正在连接 ${this.config.host}:${this.config.port || 25565}（版本 ${verLabel}）…`, { important: true });

        this._proxyStatus = null;
        try {
            this._connectionProxy = require('./utils/botProxy').loadBotProxy(this.config.id);
        } catch (_) {
            this._fatalReason = '代理配置不可用，已阻止直连；请检查代理配置及到期日期';
            logger.error(`[${this.config.username}] ${this._fatalReason}`);
            logger.flush();
            this.uiLog(this._fatalReason, { level: 'error', important: true });
            this.io.to(this._room).to('admin').emit('status', { user: this.config.username, ownerId: this.config.ownerId, online: false });
            return;
        }
        if (this._connectionProxy) this.uiLog(`本账号使用 SOCKS5 ${this._connectionProxy.host}:${this._connectionProxy.port}，故障不回退直连`);

        // 自动识别 Forge/FML 模组服：首次连接前快速 ping 探测（约 50–150ms），
        // 命中 1.7–1.12 FML 服务器即自动启用 Forge 握手并读取服务器模组表，无需手动开关。
        // 若代理服在 ping 阶段隐藏 modinfo，则首次连接被 Forge 拒收后由 kicked 回退自动切换。
        const forceForge = !!this.config.settings?.forge;
        if (this._forgeProbe === undefined) {
            if (forceForge) this.uiLog('Forge：正在探测服务器模组…');
            const probe = await this.probeForgeServer();
            if (this._epoch !== epoch || this.destroyed) return; // ping 期间被停止/重连 → 放弃本次
            if (probe) {
                this._forgeProbe = probe;
                if (probe.isForge) {
                    this._autoForge = true;
                    this.uiLog(`🔍 自动识别到 Forge/FML 服务器（模组 ${probe.mods.length} 个）`);
                }
            }
        }
        const useForge = forceForge || !!this._autoForge;
        this._usingForge = useForge;
        if (useForge) {
            const detectedMods = this._forgeProbe?.mods;
            const cfgMods = Array.isArray(this.config.settings?.forgeMods) ? this.config.settings.forgeMods : [];
            this._forgeMods = detectedMods?.length ? detectedMods : cfgMods;
            if (forceForge && !this._forgeProbe?.isForge) {
                this.uiLog(`Forge：模组 ${this._forgeMods.length} 个（${detectedMods?.length ? '自动探测 ✓' : '配置/空'}）`);
            }
        } else {
            this._forgeMods = [];
        }

        try {
            const auth = this.config.auth || 'offline';
            // 版本 "auto"/未填：优先复用 probeForgeServer() 刚拿到的 SLP 协议版本（省掉 mineflayer 第二次 ping）；
            // 若未探测到受支持版本则留 undefined 交给 mineflayer 自行协商。
            const explicitVersion = this.config.version && this.config.version !== 'auto' ? this.config.version : undefined;
            let wantVersion = explicitVersion || this._autoVersionOverride || this._forgeProbe?.detectedVersion || undefined;
            if (!explicitVersion && !wantVersion && this._forgeProbe) {
                // 服务器 ping 返回了非标准协议（如 proto=-1）且未带可识别版本串：
                // 绝不把 version=undefined 交给存在 bug 的 minecraft-protocol autoVersion，直接从常用版本依次试连。
                wantVersion = this.pickAutoFallbackVersion(useForge) || (useForge ? '1.12.2' : '1.20.1');
                this.uiLog(`⚠️ 服务器通告了非标准协议（${this._forgeProbe.pingVersionName || '?'} / proto=${this._forgeProbe.pingProtocol ?? '?'}），先尝试使用 ${wantVersion} 连接（如不匹配将自动切换，也可在编辑中手动指定）`);
            } else if (!explicitVersion && this._autoVersionOverride) {
                this.uiLog(`🔎 自动版本切换尝试：${this._autoVersionOverride}`);
            } else if (!explicitVersion && this._forgeProbe?.detectedVersion) {
                const meta = this._forgeProbe.pingVersionName ? `（服务器通告: ${this._forgeProbe.pingVersionName}）` : '';
                this.uiLog(`🔎 自动识别游戏版本：${this._forgeProbe.detectedVersion}${meta}；若识别有误可在编辑中手动指定`);
            }
            if (!explicitVersion && wantVersion) {
                this._activeAutoVersion = wantVersion;
                if (!this._triedAutoVersions) this._triedAutoVersions = new Set();
                this._triedAutoVersions.add(wantVersion);
            } else {
                this._activeAutoVersion = null;
            }
            const viewDistance = resolveViewDistance(this.config.settings);
            this._viewDistanceRadius = effectiveChunkRadius(viewDistance);
            this._configuredViewDistance = viewDistance;
            this._appliedViewDistance = this._viewDistanceRadius;
            this._chunkIdleSince = 0;
            this._chunkLastBlockKey = null;
            this._chunkRetentionShrunk = false;
            const botOpts = {
                host: this.config.host,
                port: this.config.port || 25565,
                username: this.config.username,
                auth,
                ...(wantVersion ? { version: wantVersion } : {}),
                // 省内存：只接收近处区块（区块数据是每个 bot 内存/解包 CPU 的大头）。可按 settings.viewDistance 覆盖。
                viewDistance,
                // 禁用未消费的高频内置插件（particle/sound 等），lite 假人额外禁用 20+ 玩法插件
                plugins: disabledMineflayerPlugins(this.config.settings),
                hideErrors: true
            };
            let watchdogMs = auth === 'microsoft' ? 180_000 : 45_000;
            let armConnectWatchdog = null;
            if (auth === 'microsoft') {
                // 正版登录：令牌缓存进引擎数据目录（跟随 /data 卷迁移，重启免重新验证）；
                // 首次需设备码验证——把验证地址+代码推到 UI 日志，用户在任意浏览器完成即可。
                const { dataPath } = require('./config/paths');
                botOpts.profilesFolder = dataPath('msa-cache');
                botOpts.onMsaCode = (data) => {
                    watchdogMs = 15 * 60 * 1000;
                    armConnectWatchdog?.(watchdogMs);
                    const url = (data && (data.verification_uri || data.verificationUri)) || 'https://microsoft.com/link';
                    const code = (data && (data.user_code || data.userCode)) || '(未知)';
                    const msg = `🔑 微软正版验证：浏览器打开 ${url} 输入代码 ${code}（限时约15分钟，验证一次后引擎会记住）`;
                    logger.info(`[${this.config.username}] ${msg}`);
                    this.uiLog(msg);
                };
            }
            Object.assign(botOpts, require('./utils/botProxy').proxyOptions(this._connectionProxy, this.config,
                () => this._epoch === epoch && !this.destroyed,
                status => { this._proxyStatus = status; this.uiLog(`SOCKS5 隧道已连接：${status.endpoint}`); }));
            this.bot = mineflayer.createBot(botOpts);
            this._lastServerPacketAt = Date.now();

            // 建连/登录超时看门狗：minecraft-protocol 的 30s keepAlive 超时仅在收到首个 keep_alive 包后才生效；
            // 手机切网若卡在 TCP/FML/正版令牌阶段会导致永远挂起，这里负责自动回收并重连。
            armConnectWatchdog = (ms) => {
                if (this._connectWatchdog) {
                    clearTimeout(this._connectWatchdog);
                    this._connectWatchdog = null;
                }
                if (this.destroyed || this.isExplicitlyQuitting || this._hasSpawned) return;
                this._connectWatchdog = setTimeout(() => {
                    this._connectWatchdog = null;
                    if (this._epoch !== epoch || this._hasSpawned || this.destroyed || this.isExplicitlyQuitting) return;
                    const sec = Math.max(1, Math.round(ms / 1000));
                    logger.warn(`[${this.config.username}] 连接/登录超时（${sec}s 未进入游戏），正在重建连接`);
                    logger.flush();
                    this.uiLog(`⚠️ 连接/登录超时（${sec}s 未进入游戏），正在重建连接…`, { level: 'warn', important: true });
                    this.cleanup();
                    this.handleReconnect();
                    this.io.to(this._room).to('admin').emit('status', { user: this.config.username, ownerId: this.config.ownerId, online: false });
                }, ms);
                this._connectWatchdog.unref?.();
            };
            armConnectWatchdog(watchdogMs);

            const enableTcpKeepAlive = (sock) => {
                try {
                    if (sock && !sock.destroyed && typeof sock.setKeepAlive === 'function') {
                        sock.setKeepAlive(true, 15000);
                    }
                } catch (_e) { /* ignore */ }
            };
            if (this.bot?._client) {
                enableTcpKeepAlive(this.bot._client.socket);
                this.bot._client.once('connect', () => enableTcpKeepAlive(this.bot?._client?.socket));
                this.bot._client.on('packet', () => {
                    this._lastServerPacketAt = Date.now();
                });
            }

            // 底层封包降噪：阻断未加载区块的孤立 update_light 幽灵块；lite 假人过滤主城高频他者实体包
            attachPacketFilter(this);

            // 龙核心底层只被动收包；是否发送按键由当前服务器适配配置决定。
            require('./modules/dragoncore/runtime').attachDragonCore(this, this.bot._client);

            // Forge/FML 模组服：伪装 Forge 客户端 + FML 握手状态机（见 instance/forge.js）
            if (useForge && this.bot._client) {
                this.installFmlHandshake(this.bot._client);
            }

            // 寻路插件按需懒加载（见 spawn）：纯挂机/钓鱼/待命的 bot 不挂载 20Hz physicsTick 与 blockUpdate 监听，
            // 首次有模块/脚本访问 bot.pathfinder 时自动加载。
            this._pathfinderLoaded = false;

            // 关键：捕获 bot._client 的错误，防止崩溃
            if (this.bot._client) {
                this.bot._client.on('error', (err) => {
                    logger.error(`[${this.config.username}] 客户端错误:`, err.message);
                    // 不抛出，让 'end' 事件处理重连
                });
            }

            this.bot.once('spawn', () => {
              try {
                this._hasSpawned = true;
                this._connEpoch = (this._connEpoch || 0) + 1;
                this._worldEpoch = (this._worldEpoch || 0) + 1;
                this._lastServerPacketAt = Date.now();
                if (this._connectWatchdog) {
                    clearTimeout(this._connectWatchdog);
                    this._connectWatchdog = null;
                }
                if (this._preSpawnErrTimer) {
                    clearTimeout(this._preSpawnErrTimer);
                    this._preSpawnErrTimer = null;
                }
                this.spawnedAt = Date.now(); // 本次在线起点（用于在线时长显示）
                this._lastDisconnectReason = null;
                this.onSessionEvent?.({ type: 'online', at: this.spawnedAt, host: this.config.host });
                // 若服务器屏蔽了 SLP ping 但已成功进服，则缓存当前结果，避免后续断线重连再等 ping 超时
                if (this._forgeProbe === undefined) {
                    this._forgeProbe = { isForge: !!this._usingForge, fmlVersion: 0, mods: this._forgeMods || [] };
                }
                // 不立即清零：稳定在线 30 秒才认为连接健康，避免"登录即被踢"的抖动循环绕过重试上限
                if (this.stableTimer) clearTimeout(this.stableTimer);
                this.stableTimer = setTimeout(() => {
                    const hadRetries = this.reconnectAttempts > 0;
                    this.reconnectAttempts = 0;
                    this.reconnectBackoff = 1;
                    logger.info(`[${this.config.username}] 连接稳定，已重置重连计数`);
                    if (hadRetries) {
                        this.uiLog('✅ 连接已稳定，重连计数已清零', { important: true });
                    }
                }, 30000);

                logger.info(`[${this.config.username}] 登录成功，正在挂载功能模块...`);
                logger.flush();
                this.uiLog('✅ 已进入服务器', { important: true });
                this.notifyEvent('online', '已进入服务器'); // 默认关（重连成功也算，开着会偏吵）

                // 1.5 按需懒加载寻路/采集插件（仅非 lite）：此时 bot.registry 已就绪，首次访问立即同步注入；
                // 纯挂机不寻路的 bot 零 pathfinder physicsTick/blockUpdate/Movements 开销。
                if (!this.config.settings?.lite) {
                    this._installLazyPlugins(this.bot);
                }

                // 1.6 静止物理休眠：落地静止 ≥3s 自动暂停 20Hz 物理仿真，击退/传送/按键/寻路/方块变动 0ms 唤醒
                attachIdlePhysics(this);

                // 2. 模块挂载：逐个 try/catch 隔离——单个模块构造抛错不再连累后续模块与状态推送
                // lite 假人（氛围组）：防挂机踢 + 视角/背包（这两个只挂函数/轻监听，重活都在用户点开时才发生），
                // 其余功能模块（战斗/寻路/脚本等常驻监听）一律不挂，单只内存/CPU 压到最低
                const MODULE_NAMES = this.config.settings?.lite ? ['anti_afk', 'bot_viewer', 'player_inventory'] : [
                    'anti_afk', 'combat', 'fishing', 'scheduler', 'player_inventory',
                    'interact', 'automine', 'trash_cleaner', 'auto_farm', 'mob_hunter',
                    'follow', 'scoreboard', 'script_engine', 'window_gui',
                    'custom_js', 'bot_viewer', 'message_monitor', 'auto_use',
                    'auto_chat', 'player_watch', 'particle_observer',
                ];
                for (const name of MODULE_NAMES) {
                    try {
                        require(`./modules/${name}`)(this);
                    } catch (err) {
                        logger.error(`[${this.config.username}] 模块[${name}]挂载失败:`, err?.message || err);
                    }
                }

                // 3. 配置恢复：统一恢复各模块上次的激活状态（含自动挖矿断线续挖）
                try {
                    this.restoreModules(this.config.settings || {});
                } catch (err) {
                    logger.error(`[${this.config.username}] 模块状态恢复失败:`, err?.message || err);
                }

                // 4. 自动注册/登录：配置了密码则延迟2秒发送。
                // - 首次进服且配了 registerCommand（AuthMe 类登录服）→ 发注册指令并持久化 registered，
                //   本次会话不再发登录（注册成功通常自动登录；若服上已有此名，注册报错无害，下次会话走登录）
                // - 其余情况发 loginCommand。两种模板都支持 {password}/{username} 占位，
                //   模板没写 {password} 时把密码追加在末尾；登录默认 "/login {password}"。
                // 适配 /l、/login、AuthMe 等各种离线服登录指令；正版(microsoft)服一般不设密码，自然跳过。
                if (this.config.password && this.config.auth !== 'microsoft') {
                    this.pushOneShot(() => {
                        try {
                            if (this.bot && this._epoch === epoch) {
                                const s = this.config.settings || {};
                                const firstAuth = !!(s.registerCommand && !s.registered);
                                const rawTpl = firstAuth
                                    ? String(s.registerCommand)
                                    : String(this.config.loginCommand || '/login {password}');
                                const { isChatBlocked, validateAuthCommandTemplate } = require('./utils/chatSafety');
                                const checked = validateAuthCommandTemplate(rawTpl);
                                if (!checked.ok || !checked.template) {
                                    logger.warn(`[${this.config.username}] ${firstAuth ? '注册' : '登录'}指令模板无效，已跳过自动发送（${checked.error || '空模板'}）`);
                                    return;
                                }
                                const tpl = checked.template;
                                let cmd = tpl
                                    .replace(/\{username\}/g, () => String(this.config.username || ''))
                                    .replace(/\{password\}/g, () => String(this.config.password || ''));
                                if (!tpl.includes('{password}')) cmd = `${cmd} ${this.config.password}`;
                                // 渲染后二次校验：必须以 / 开头、无控制字符、未落入黑名单，防止将登录凭据发送到公共聊天
                                if (!cmd.startsWith('/') || isChatBlocked(cmd)) {
                                    logger.warn(`[${this.config.username}] ${firstAuth ? '注册' : '登录'}命令渲染结果被安全策略拦截，已拒绝发送`);
                                    return;
                                }
                                this.bot.chat(cmd);
                                if (firstAuth) {
                                    s.registered = true;
                                    this.config.settings = s;
                                    if (typeof this.saveConfig === 'function') this.saveConfig();
                                }
                                logger.info(`[${this.config.username}] 已自动发送${firstAuth ? '注册' : '登录'}指令`);
                            }
                        } catch (err) {
                            logger.error(`[${this.config.username}] 自动登录失败:`, err?.message || err);
                        }
                    }, 2000); // 延迟2秒，给服务器加载时间（句柄入 timers，断线即取消）
                }

                // 仅当 pathfinder 已被恢复的模块唤醒时才应用移动策略（避免为空闲 bot 强制加载 pathfinder）
                if (this._pathfinderLoaded) this.applyMovements();
              } catch (err) {
                logger.error(`[${this.config.username}] spawn 处理异常:`, err?.message || err);
              } finally {
                // 状态同步必须启动（即便上面出错），否则前端会一直显示离线
                if (this.statusTimer) clearInterval(this.statusTimer);
                this.statusTimer = setInterval(() => this.updateStatus(), 2000);
                // 定期裁剪超距残留区块（每 30s）：挂机静止 ≥60s 或 lite 假人无 3D 视角时收缩至半径 2，移动/开视角立即恢复
                const pruneTimer = setInterval(() => {
                    const pos = this.bot?.entity?.position;
                    if (!pos || this._epoch !== epoch) return;
                    const now = Date.now();
                    const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
                    const busy = Boolean(
                        this._viewerActive ||
                        this._viewerPort ||
                        this.autoMineTask?.active ||
                        this.farmTask?.active ||
                        this.mobHunterTask?.active ||
                        this.followTask?.active ||
                        this._runningScript ||
                        this._customJs ||
                        this._rawTimer ||
                        this._lightWalkActive ||
                        (this._pathfinderLoaded && this.bot?.pathfinder?.goal),
                    );
                    if (busy || key !== this._chunkLastBlockKey) {
                        this._chunkIdleSince = now;
                        this._chunkLastBlockKey = key;
                    } else if (!this._chunkIdleSince) {
                        this._chunkIdleSince = now;
                        this._chunkLastBlockKey = key;
                    }
                    const plan = computeChunkPruneLimit(this, now);
                    if (
                        plan.idle &&
                        plan.targetViewDistance != null &&
                        plan.targetViewDistance < (this._appliedViewDistance || this._viewDistanceRadius || 4)
                    ) {
                        this.applyClientViewDistance(plan.targetViewDistance);
                        this._chunkRetentionShrunk = true;
                    } else if (!plan.idle && this._chunkRetentionShrunk) {
                        this.restoreChunkRetention();
                    }
                    pruneDistantChunks(this.bot, plan.limit);
                }, 30000);
                this.timers.push(pruneTimer);

                // 60s 服务器收包静默看门狗：手机休眠断网导致半开僵尸连接（socket 未报错也未触发 end）时主动重建
                const silenceTimer = setInterval(() => {
                    if (
                        !this._hasSpawned ||
                        !this.bot ||
                        this._epoch !== epoch ||
                        this.destroyed ||
                        this.isExplicitlyQuitting ||
                        this.config.settings?.autoReconnect === false
                    ) {
                        return;
                    }
                    const lastAt = this._lastServerPacketAt || this.spawnedAt || 0;
                    if (lastAt > 0 && Date.now() - lastAt >= 60_000) {
                        logger.warn(`[${this.config.username}] 超过 60 秒未收到服务器数据包（疑似后台半开死连接），正在重建连接`);
                        logger.flush();
                        this.uiLog('⚠️ 超过 60 秒未收到服务器响应，正在重建连接…', { level: 'warn', important: true });
                        this._lastDisconnectReason = { reason: 'timeout', detail: '超过 60 秒未收到服务器响应' };
                        this.cleanup();
                        this.handleReconnect();
                        this.io.to(this._room).to('admin').emit('status', { user: this.config.username, ownerId: this.config.ownerId, online: false });
                    }
                }, 20_000);
                silenceTimer.unref?.();
                this.timers.push(silenceTimer);
              }
            });

            this.setupEvents();
        } catch (err) {
            logger.error(`[${this.config.username}] 初始化失败:`, err.message);
            logger.flush();
            this.uiLog(`初始化失败: ${err?.message || err}`, { level: 'error', important: true });
            this.handleReconnect();
        }
    }

    // restoreModules（重连后自动续上各模块激活状态）：见 instance/restore.js

    handleReconnect() {
        if (this.isExplicitlyQuitting || this.destroyed) return;
        // 先清理旧重连定时器，杜绝异常路径连续触发两次 handleReconnect 留下孤儿定时器把新会话踢掉
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }

        // 自动识别 Forge 回退：原版直连被 Forge 拒收时快速切 Forge 模式重连一次（不计入重试次数/退避）
        if (this._forgeRetry) {
            this._forgeRetry = false;
            logger.info(`[${this.config.username}] 自动切换为 Forge 模式，1.5 秒后重连`);
            logger.flush();
            this.uiLog('🔄 自动切换为 Forge 模式，1.5 秒后重连…', { level: 'warn', important: true });
            this.reconnectTimer = setTimeout(() => this.init(), 1500);
            return;
        }

        // 自动版本回退：服务端返回非标准协议或版本不匹配时快速切换候选版本重连
        if (this._versionRetry) {
            this._versionRetry = false;
            logger.info(`[${this.config.username}] 自动切换版本为 ${this._autoVersionOverride}，1.2 秒后重连`);
            logger.flush();
            this.uiLog(`🔄 自动切换版本为 ${this._autoVersionOverride}，1.2 秒后重连…`, { level: 'warn', important: true });
            this.reconnectTimer = setTimeout(() => this.init(), 1200);
            return;
        }

        // 用户关闭了自动重连：断线后不再重连（fatal 之外的主动选择）
        if (this.config.settings?.autoReconnect === false) {
            logger.info(`[${this.config.username}] 自动重连已关闭，断开后不重连`);
            logger.flush();
            this.uiLog('⏹ 自动重连已关闭，断开后不重连', { level: 'warn', important: true });
            this.io.to(this._room).to('admin').emit('bot_error', {
                user: this.config.username,
                ownerId: this.config.ownerId,
                error: '已关闭自动重连'
            });
            return;
        }

        // 不可恢复的断开（被ban/白名单/版本不符等）：停止重连并通知，不消耗重试次数
        if (this._fatalReason) {
            logger.error(`[${this.config.username}] 不可恢复的断开(${this._fatalReason})，停止重连`);
            logger.flush();
            this.uiLog(`⛔ 已停止重连（不可恢复）：${this._fatalReason}`, { level: 'error', important: true });
            this.io.to(this._room).to('admin').emit('bot_error', {
                user: this.config.username,
                ownerId: this.config.ownerId,
                error: `已停止重连：${this._fatalReason}`
            });
            // 「彻底掉线且不会自己回来」是挂机场景最需要推到手机的事件
            this.notifyEvent('offline', `已停止重连（不可恢复）：${this._fatalReason}`);
            return;
        }

        // 维护型踢出（白名单类）：超长间隔低频重试，不消耗重试次数——服务器维护结束后自己回来。
        // 一次性标记：本次调度用掉即清；若重试又被白名单踢，kicked 事件会重新设置。
        if (this._maintenanceKick) {
            this._maintenanceKick = false;
            const mDelay = 10 * 60; // 10 分钟
            logger.warn(`[${this.config.username}] 疑似服务器维护（白名单模式），${mDelay / 60} 分钟后重试`);
            logger.flush();
            this.uiLog(`🛠 疑似服务器维护中（白名单/whitelist），${mDelay / 60} 分钟后自动重试`, { level: 'warn', important: true });
            this.reconnectTimer = setTimeout(() => this.init(), mDelay * 1000);
            return;
        }

        if (this.maxReconnectAttempts > 0 && this.reconnectAttempts >= this.maxReconnectAttempts) {
            logger.error(`[${this.config.username}] 达到最大重连次数(${this.maxReconnectAttempts})，停止重连`);
            logger.flush();
            this.uiLog(`⛔ 达到最大重连次数（${this.maxReconnectAttempts}），已停止重连`, { level: 'error', important: true });
            this.io.to(this._room).to('admin').emit('bot_error', {
                user: this.config.username,
                ownerId: this.config.ownerId,
                error: '达到最大重连次数，已停止重连'
            });
            this.notifyEvent('offline', `达到最大重连次数（${this.maxReconnectAttempts}），已停止重连`);
            return;
        }

        this.reconnectAttempts++;
        const baseDelay = this.config.settings?.reconnectDelay || 5;
        const jitter = 0.8 + Math.random() * 0.4;
        const delay = Math.max(2, baseDelay * this.reconnectBackoff * jitter);
        this.reconnectBackoff = Math.min(this.reconnectBackoff * 1.5, 10);

        logger.info(`[${this.config.username}] 将在 ${delay.toFixed(1)}秒后重连 (第${this.reconnectAttempts}次尝试)`);
        logger.flush();
        this.uiLog(`将在 ${delay.toFixed(1)} 秒后重连（第 ${this.reconnectAttempts} 次）`, { level: 'warn', important: true });

        this.reconnectTimer = setTimeout(() => this.init(), delay * 1000);
    }

    onNetworkChanged(staggerMs = 0) {
        if (
            this.destroyed ||
            this.isExplicitlyQuitting ||
            this._fatalReason ||
            this.config.settings?.autoReconnect === false
        ) {
            return false;
        }
        const delayMs = Math.max(300, Number(staggerMs) || 0);
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
            this.reconnectBackoff = 1;
            logger.info(`[${this.config.username}] 检测到网络变化，立即尝试重连`);
            logger.flush();
            this.uiLog('🌐 检测到网络变化，立即尝试重连…', { level: 'warn', important: true });
            this.reconnectTimer = setTimeout(() => this.init(), delayMs);
            return true;
        }
        if (!this._hasSpawned && this.bot) {
            logger.info(`[${this.config.username}] 检测到网络变化，重建连接中`);
            logger.flush();
            this.uiLog('🌐 检测到网络变化，重建连接中…', { level: 'warn', important: true });
            this.cleanup();
            this.reconnectBackoff = 1;
            this.reconnectTimer = setTimeout(() => this.init(), delayMs);
            return true;
        }
        if (this._hasSpawned && this.bot) {
            const lastAt = this._lastServerPacketAt || this.spawnedAt || 0;
            const staleSocket = lastAt > 0 && Date.now() - lastAt > 12_000;
            if (this.bot?._client?.socket?.destroyed || staleSocket) {
                logger.warn(`[${this.config.username}] 检测到网络变化且连接已失效/静默，正在重连`);
                logger.flush();
                this.uiLog('🌐 检测到网络变化且连接已失效/静默，正在重连…', { level: 'warn', important: true });
                this.cleanup();
                this.reconnectBackoff = 1;
                this.reconnectTimer = setTimeout(() => this.init(), delayMs);
                return true;
            }
            return false;
        }
        if (!this._hasSpawned && !this.bot) {
            logger.info(`[${this.config.username}] 检测到网络恢复，尝试重新连接`);
            logger.flush();
            this.uiLog('🌐 检测到网络恢复，尝试重新连接…', { level: 'warn', important: true });
            this.reconnectBackoff = 1;
            this.reconnectTimer = setTimeout(() => this.init(), delayMs);
            return true;
        }
        return false;
    }

    // setupEvents（消息流/断线/降噪/踢出/死亡处理）：见 instance/events.js
    // updateStatus / hasWatchers（状态推送 + 观众门控）：见 instance/status.js

    // minecraft-data 单例缓存（按版本）：避免各模块各自重复 require/实例化（重活，尤其高频调用处）。
    getMcData() {
        const v = this.bot?.version;
        if (!this._mcData || this._mcDataVersion !== v) {
            this._mcData = require('minecraft-data')(v);
            this._mcDataVersion = v;
        }
        return this._mcData;
    }

    // 按需懒加载 pathfinder：避免不寻路的挂机 bot 常驻 20Hz monitorMovement + blockUpdate 监听。
    _installLazyPlugins(bot) {
        if (!bot) return;
        const self = this;
        if (!Object.hasOwn(bot, 'pathfinder')) {
            Object.defineProperty(bot, 'pathfinder', {
                configurable: true,
                enumerable: true,
                get() {
                    if (self.destroyed || self._cleaningUp || self.bot !== bot) return undefined;
                    delete bot.pathfinder;
                    const beforePhysicsListeners = typeof bot.listenerCount === 'function' ? bot.listenerCount('physicsTick') : 0;
                    bot.loadPlugin(pathfinder);
                    const afterPhysicsListeners = typeof bot.listenerCount === 'function' ? bot.listenerCount('physicsTick') : beforePhysicsListeners + 1;
                    self._pathfinderPhysicsListeners = Math.max(0, afterPhysicsListeners - beforePhysicsListeners);
                    self._pathfinderLoaded = true;
                    // 寻路设新目标时立即唤醒物理休眠与区块保留（0ms 响应），并停止轻量寻路
                    if (bot.pathfinder && typeof bot.pathfinder.setGoal === 'function') {
                        const origSetGoal = bot.pathfinder.setGoal;
                        bot.pathfinder.setGoal = function wrappedSetGoal(goal, ...rest) {
                            if (goal) {
                                self.stopLightWalk?.();
                                self.wakePhysics?.();
                                self.restoreChunkRetention?.();
                            }
                            return origSetGoal.call(this, goal, ...rest);
                        };
                    }
                    try {
                        if (bot.pathfinder) bot.pathfinder.setMovements(self.makeMovements());
                    } catch (e) {
                        logger.error(`[${self.config.username}] 应用寻路策略失败:`, e.message);
                    }
                    return bot.pathfinder;
                },
            });
        }
    }

    /** 标记即将到来的 GUI 归属自动任务（带短时效，避免延迟开窗脱离栈后丢失归属）。 */
    markAutoGuiIntent(label, ttlMs = 3000) {
        this._manualGuiUntil = 0;
        this._autoGuiIntent = {
            label: String(label || '自动任务'),
            until: Date.now() + Math.max(200, Number(ttlMs) || 3000),
        };
    }

    clearAutoGuiIntent() {
        this._autoGuiIntent = null;
    }

    /** 记录用户手动触发的交互/菜单动作，防止运行中的后台脚本将手动弹窗误判为自动窗口(P2-28)。 */
    markManualGuiIntent(ttlMs = 8000) {
        this._autoGuiIntent = null;
        this._manualGuiUntil = Date.now() + Math.max(500, Number(ttlMs) || 8000);
    }

    /** 返回当前驱动 GUI 窗口的自动任务来源；人工交互返回 null。 */
    getAutoGuiSource() {
        if (Array.isArray(this._autoGuiStack) && this._autoGuiStack.length > 0) {
            const entry = this._autoGuiStack[this._autoGuiStack.length - 1];
            return String(entry?.label ?? entry);
        }
        if (this._fishValuationProcess) return '库存估值';
        const now = Date.now();
        if (now < (this._manualGuiUntil || 0)) return null;
        if (this._autoGuiIntent && now < this._autoGuiIntent.until) {
            return this._autoGuiIntent.label;
        }
        if (this._customJs?.name) return `JS：${this._customJs.name}`;
        return null;
    }

    /** 在自动 GUI 上下文中执行操作，结束后自动退栈。 */
    async withAutoGui(label, fn) {
        const stack = this._autoGuiStack ||= [];
        const entry = { label: String(label || '自动任务') };
        stack.push(entry);
        try {
            return await fn();
        } finally {
            const index = stack.indexOf(entry);
            if (index >= 0) stack.splice(index, 1);
        }
    }

    /** 停止轻量只读寻路（不触碰懒加载的 bot.pathfinder）。 */
    stopLightWalk() {
        try {
            this._activeLightWalk?.cancel?.();
        } catch (_e) { /* ignore */ }
        this._activeLightWalk = null;
        this._lightWalkActive = false;
    }

    /** 实时调整发往服务器的客户端视距（仅当变化且底层支持时发送 settings 包）。 */
    applyClientViewDistance(vd) {
        if (vd == null || !this.bot?.settings || typeof this.bot.setSettings !== 'function' || !this.bot._client?.write) {
            return;
        }
        const nextRadius = effectiveChunkRadius(vd);
        if (this._appliedViewDistance === nextRadius) return;
        try {
            this.bot.setSettings({ viewDistance: vd });
            this._appliedViewDistance = nextRadius;
        } catch (_e) { /* ignore */ }
    }

    /** 同步当前所需客户端视距：取「配置基础视距」与「全部活跃 3D 视角最大视距」之较大者(P2-35)。 */
    syncClientViewDistance() {
        if (this._chunkRetentionShrunk) return;
        const baseRadius = this._viewDistanceRadius || 4;
        const viewerRadius = this._viewerActive && Number.isFinite(this._viewerDistance) && this._viewerDistance > 0
            ? Math.min(7, Math.floor(this._viewerDistance))
            : 0;
        if (viewerRadius > baseRadius) {
            this.applyClientViewDistance(viewerRadius);
        } else {
            this.applyClientViewDistance(this._configuredViewDistance ?? baseRadius);
        }
    }

    /** 移动或开启 3D 视角时重置静止计时并在曾收缩过时立即恢复正常区块接收视距。 */
    restoreChunkRetention(requestedRadius) {
        this._chunkIdleSince = 0;
        const baseRadius = this._viewDistanceRadius || 4;
        const reqVal = Number.isFinite(requestedRadius) && requestedRadius > 0
            ? Math.min(7, Math.floor(requestedRadius))
            : 0;
        if (this._chunkRetentionShrunk) {
            this._chunkRetentionShrunk = false;
            const target = Math.max(
                baseRadius,
                reqVal,
                Number.isFinite(this._viewerDistance) ? Math.min(7, Math.floor(this._viewerDistance)) : 0,
            );
            this.applyClientViewDistance(target > baseRadius ? target : (this._configuredViewDistance ?? baseRadius));
            return;
        }
        if (reqVal > 0 && reqVal !== this._viewerDistance && this._viewerActive) {
            this._viewerDistance = reqVal;
        }
        this.syncClientViewDistance();
    }

    // 仅在 pathfinder 已加载时清除目标，避免「停止/手动按键」无故唤醒懒加载的寻路插件。
    clearPathfinderGoal() {
        this.stopLightWalk();
        if (this._pathfinderLoaded && this.bot?.pathfinder) {
            this.bot.pathfinder.setGoal(null);
        }
    }

    // 构建寻路移动策略（按版本+allowDig 缓存，避免每次 move() 重扫全部 ~1000 个方块表）。
    // 默认「无破坏模式」：不挖方块、不搭脚手架、不搭柱子——多数服务器地图受保护，
    // 挖/搭都会失败并让寻路反复卡死。设 settings.allowDig=true 可恢复破坏式寻路（自建/创造服适用）。
    // fresh=true 时返回独立实例，供需要局部覆写 allowParkour/scafoldingBlocks/canDig 的模块使用，避免污染共享缓存。
    makeMovements(fresh = false) {
        const allowDig = !!this.config.settings?.allowDig;
        const v = this.bot?.version;
        if (
            !fresh &&
            this._cachedMovements &&
            this._cachedMovementsBot === this.bot &&
            this._cachedMovementsVer === v &&
            this._cachedMovementsDig === allowDig
        ) {
            return this._cachedMovements;
        }
        const mcData = this.getMcData();
        const m = new Movements(this.bot, mcData);
        m.canDig = allowDig;
        if (!allowDig) {
            m.scafoldingBlocks = []; // 不放置脚手架方块
            m.allow1by1towers = false; // 不搭柱子
        }
        if (!fresh) {
            this._cachedMovements = m;
            this._cachedMovementsBot = this.bot;
            this._cachedMovementsVer = v;
            this._cachedMovementsDig = allowDig;
        }
        return m;
    }

    // 把当前的移动策略应用到 pathfinder（仅当已加载时生效；未加载的会在首次访问时自动应用）。
    applyMovements() {
        try {
            if (this._pathfinderLoaded && this.bot?.pathfinder) {
                this.bot.pathfinder.setMovements(this.makeMovements());
            }
        } catch (e) {
            logger.error(`[${this.config.username}] 应用寻路策略失败:`, e.message);
        }
    }

    // 寻路实现：常规无破坏坐标移动优先走轻量只读寻路（不唤醒 pathfinder）；受阻或允许破坏时切回完整寻路。
    move(x, y, z) {
        this.restoreChunkRetention?.();
        const allowDig = !!this.config.settings?.allowDig;
        const canLightWalk =
            !allowDig &&
            !this.config.settings?.useLegacyPathfinder &&
            process.env.MCBOT_DISABLE_LIGHT_WALK !== '1' &&
            this.bot?.entity?.position &&
            typeof this.bot.blockAt === 'function' &&
            typeof this.bot.setControlState === 'function' &&
            typeof this.bot.look === 'function';

        if (canLightWalk) {
            this.clearPathfinderGoal();
            const epoch = this._epoch;
            const gx = Math.floor(x);
            const gy = Math.floor(y);
            const gz = Math.floor(z);
            this.io.to(this._room).to('admin').emit('log', {
                user: this.config.username,
                ownerId: this.config.ownerId,
                msg: `启动寻路至 ${x}, ${y}, ${z}（轻量无破坏模式）`,
                time: new Date().toLocaleTimeString()
            });
            walkToGoal(this.bot, { type: 'block', x: gx, y: gy, z: gz }, { timeoutMs: 45000, botInstance: this })
                .then((res) => {
                    if (
                        !res.ok &&
                        (res.reason === 'no_path' || res.reason === 'stuck') &&
                        this._epoch === epoch &&
                        this.bot?.entity &&
                        !this.destroyed &&
                        !this._cleaningUp
                    ) {
                        this.uiLog(`轻量寻路受阻（${res.reason}），自动切换至完整寻路…`);
                        if (this.bot?.pathfinder) {
                            this.bot.pathfinder.setMovements(this.makeMovements());
                            this.bot.pathfinder.setGoal(new goals.GoalBlock(gx, gy, gz));
                        }
                    }
                })
                .catch(() => {});
            return;
        }

        if (this.bot?.pathfinder) {
            this.bot.pathfinder.setMovements(this.makeMovements());
            this.bot.pathfinder.setGoal(new goals.GoalBlock(x, y, z));

            const mode = allowDig ? '破坏' : '无破坏';
            this.io.to(this._room).to('admin').emit('log', {
                user: this.config.username,
                ownerId: this.config.ownerId,
                msg: `启动寻路至 ${x}, ${y}, ${z}（${mode}模式）`,
                time: new Date().toLocaleTimeString()
            });
        }
    }

    // 辅助存盘：供模块（如 fishing.js）在自动关闭时调用
    saveConfig() {
        if (typeof this.saveCallback === 'function') {
            this.saveCallback();
        }
    }

    cleanup() {
        this._cleaningUp = true;
        try {
        if (this._hasSpawned && this.spawnedAt) {
            const endInfo = this._lastDisconnectReason;
            this._lastDisconnectReason = null;
            this.spawnedAt = 0;
            try {
                this.onSessionEvent?.({
                    type: 'offline',
                    at: Date.now(),
                    reason: endInfo?.reason || 'disconnect',
                    detail: endInfo?.detail || null,
                });
            } catch (_e) { /* ignore */ }
        } else {
            this._lastDisconnectReason = null;
            this.spawnedAt = 0;
        }
        this.stopLightWalk?.();
        // 1. 调用所有模块的清理钩子
        if (this.cleanupHooks && this.cleanupHooks.length > 0) {
            this.cleanupHooks.forEach(hook => {
                try {
                    hook();
                } catch (err) {
                    logger.error(`[${this.config.username}] 模块清理失败:`, err.message);
                }
            });
            // 清空钩子数组，准备下次重新注册
            this.cleanupHooks = [];
        }

        // 2. 清理所有定时器
        if (this.timers && this.timers.length > 0) {
            this.timers.forEach(timer => {
                try {
                    clearTimeout(timer);
                    clearInterval(timer);
                } catch (_err) {
                    // 忽略清理失败的定时器
                }
            });
            this.timers = [];
        }

        // 3. 清理消息缓冲定时器
        if (this.msgTimeout) {
            clearTimeout(this.msgTimeout);
            this.msgTimeout = null;
            this.msgBuffer = "";
        }

        // 4. 清理重连和状态定时器
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }

        if (this._connectWatchdog) {
            clearTimeout(this._connectWatchdog);
            this._connectWatchdog = null;
        }

        if (this._preSpawnErrTimer) {
            clearTimeout(this._preSpawnErrTimer);
            this._preSpawnErrTimer = null;
        }

        this._hasSpawned = false;

        if (this.stableTimer) {
            clearTimeout(this.stableTimer);
            this.stableTimer = null;
        }

        if (this.statusTimer) {
            clearInterval(this.statusTimer);
            this.statusTimer = null;
        }

        // 4.5 重置 rawMove 与运行期缓存
        this._rawTimer = null;
        this._raw = null;
        this._rawPhysicsEnabled = undefined;
        this._manualControlStates?.clear();
        this._manualControlActive = false;
        this.bodyBusy = 0;
        this._lightWalkActive = false;
        this._activeLightWalk = null;
        this._chunkIdleSince = 0;
        this._chunkLastBlockKey = null;
        this._chunkRetentionShrunk = false;
        this._appliedViewDistance = this._viewDistanceRadius || 4;
        this._pathfinderLoaded = false;
        this._pathfinderPhysicsListeners = undefined;
        this._autoGuiStack = [];
        this._autoGuiIntent = null;
        this._manualGuiUntil = 0;
        this._lastStatusSig = null;
        this._itemTotals = null;
        this._cachedMovements = null;
        this._cachedMovementsBot = null;
        this._cachedMovementsVer = null;
        this._cachedMovementsDig = null;
        this._signScanCache = null;
        this._dragonCore = null;
        this._dragonCoreClient = null;
        this._lastServerPacketAt = 0;

        // 5. 清理bot实例
        if (this.bot) {
            const bot = this.bot;
            this.bot = null;
            // 先摘除我们自己的核心监听（特别是 'end'，避免 quit()/emit('end') 再触发 handleReconnect），
            // 但保留 mineflayer 内部 'end' 清理（physics.js 的 clearInterval(doPhysicsTimer) 等）。
            // 旧实现先 removeAllListeners() 再 quit()，把 physics 的 'end' 监听抹掉了，
            // 导致每次 stop/reconnect/delete 都永久泄漏一个 20Hz 定时器与整棵 bot/world 区块树！
            if (this._detachCoreEvents) {
                try { this._detachCoreEvents(); } catch (_e) { /* ignore */ }
                this._detachCoreEvents = null;
            }
            try {
                bot.quit();
            } catch (_e) {
                // 忽略quit失败
            }
            try {
                // 同步补发 'end'（逐个隔离 try/catch）：quit() 走异步关闭套接字，若立刻 removeAllListeners 会错过异步 'end'。
                // physics.js / digging.js 的 cleanup 均幂等，且单个扩展回调抛错不应阻断其余清理回调。
                for (const onEnd of bot.listeners('end')) {
                    try {
                        onEnd.call(bot, 'cleanup');
                    } catch (_e) { /* 单个收尾失败不影响其余 */ }
                }
            } catch (_e) { /* ignore */ }
            // 显式卸载全部世界区块列并清空实体/玩家表，帮助 V8 立刻回收大块缓冲区
            try { unloadAllChunks(bot); } catch (_e) { /* ignore */ }
            try {
                if (bot.entities) bot.entities = {};
                if (bot.players) bot.players = {};
            } catch (_e) { /* ignore */ }
            try { bot.removeAllListeners(); } catch (_e) { /* ignore */ }
            if (bot._client) {
                try {
                    bot._client.removeAllListeners();
                    bot._client.on('error', () => {}); // 兜底吞掉关闭后的残余套接字错误
                } catch (_e) { /* ignore */ }
            }
        }

        logger.info(`[${this.config.username}] 资源已清理`);
        } finally {
            this._cleaningUp = false;
        }
    }

    stop() {
        this.isExplicitlyQuitting = true;
        this.destroyed = true;          // 置销毁标记：任何延迟回调/陈旧定时器触发的 init() 都会 bail(CORE-1)
        // 归零重连计数：summary 的 reconnecting 按 attempts>0 推导，正在重连循环中被手动
        // 停止的 bot 若不归零，UI 会永远显示「重连中」（实际已不会再重连）
        this.reconnectAttempts = 0;
        this.reconnectBackoff = 1;
        this._lastDisconnectReason = { reason: 'stop', detail: '手动停止机器人' };
        this.cleanup();
        logger.info(`[${this.config.username}] 已停止机器人`);
        logger.flush();
        this.uiLog('⏹ 已停止机器人', { important: true });
        this.io.to(this._room).to('admin').emit('status', { user: this.config.username, ownerId: this.config.ownerId, online: false });
    }

    reconnect() {
        logger.info(`[${this.config.username}] 手动重连请求`);
        logger.flush();
        this.isExplicitlyQuitting = false;
        this.destroyed = false;         // 手动重连：撤销 stop() 的销毁标记
        this._fatalReason = null;       // 手动重连：清除致命标记，重新尝试
        this._forgeProbe = undefined;   // 手动重连：重新探测服务器类型与 Forge 模组（服务器可能变更）
        this._forgeMods = undefined;
        this._autoForge = false;
        this._forgeFallbackTried = false;
        this._forgeRetry = false;
        this._usingForge = false;
        this._autoVersionOverride = null;
        this._triedAutoVersions = new Set();
        this._versionRetry = false;
        this._activeAutoVersion = null;
        this._versionErrorScheduled = false;
        this.reconnectAttempts = 0;
        this.reconnectBackoff = 1;
        this._lastDisconnectReason = { reason: 'stop', detail: '手动触发重连' };
        this.cleanup();
        this.uiLog('🔄 手动触发重连…', { important: true });
        // 句柄入 this.reconnectTimer（cleanup 会清它）：随后的 stop()/delete 能取消，杜绝已停止的 bot 被复活(CORE-1)
        this.reconnectTimer = setTimeout(() => this.init(), 1000);
    }

    // 一键停止所有「主动行为」的持久化：把正在运行的常驻开关写入 settings 并落盘，防断线重连后自行恢复
    persistStopped() {
        const s = this.config.settings;
        if (!s) return;
        if (s.combat) s.combat = false;
        if (s.fishing) s.fishing = false;
        if (s.autoFarm) s.autoFarm = undefined;
        for (const key of ['autoMine', 'mobHunter', 'follow', 'trash_cleaner', 'autoUse']) {
            const v = s[key];
            if (v && typeof v === 'object') v.active = false;
            else if (v) s[key] = false;
        }
        this.saveConfig();
    }

    // 一键停止所有「主动行为」：脚本 + 正在执行的功能模块 + 移动/操控。
    // 有意保留 scheduler 的定时脚本（那是到点触发的调度，不属于"正在执行"，用户明确要保留）。
    stopAllActions() {
        const b = this.bot;
        this._manualControlStates?.clear();
        this._manualControlActive = false;
        // 1. 运行中的脚本（手动启动的循环/临时脚本 + 自定义 JS）
        try { this.stopScript?.(); } catch (_e) { /* ignore */ }
        try { this.stopCustomJs?.(); } catch (_e) { /* ignore */ }
        // 2. 正在执行的功能模块（逐个关，单个失败不连累其余）
        try { if (this.combatConfig) this.combatConfig.enabled = false; } catch (_e) { /* ignore */ }
        try { this.setFishing ? this.setFishing(false) : (this.fishingActive = false); } catch (_e) { /* ignore */ }
        try { this.stopAutoMine?.(); } catch (_e) { /* ignore */ }
        try { this.toggleAutoFarm?.(false, {}); } catch (_e) { /* ignore */ }
        try { this.toggleMobHunter?.(false, {}); } catch (_e) { /* ignore */ }
        try { this.toggleFollow?.(false, {}); } catch (_e) { /* ignore */ }
        try { this.toggleTrashCleaner?.(false, []); } catch (_e) { /* ignore */ }
        try { this.toggleAutoUse?.(false, {}); } catch (_e) { /* ignore */ }
        // 3. 移动 / 操控：立刻停下，不再寻路/按键（未加载 pathfinder 时不无故唤醒）
        try { this.clearPathfinderGoal(); } catch (_e) { /* ignore */ }
        try { b?.clearControlStates?.(); } catch (_e) { /* ignore */ }
        // rawMove（直发坐标包）不走 pathfinder/控制键，_rawTick 每 100ms 按 _raw 状态直发 position 包，
        // 不显式停的话「一键停止」按不住它——bot 以 4.3m/s 继续走且物理保持关闭
        try { this.stopRawMove?.(); } catch (_e) { /* ignore */ }
        try { this.persistStopped(); } catch (_e) { /* ignore */ }
        // scheduler（定时脚本）有意不动——到点运行不受影响
        try { this.uiLog?.('⏹ 已停止所有操作（定时脚本保留，到点照常运行）'); } catch (_e) { /* ignore */ }
        return { success: true };
    }

    // 地点管理（保存/删除/前往/更新到达方式）：见 instance/locations.js
}

// ===== 职责 mixin（拆分自本文件，this 语义与公共 API 不变）=====
Object.assign(BotInstance.prototype, require('./instance/forge').mixin);
Object.assign(BotInstance.prototype, require('./instance/rawMove').mixin);
Object.assign(BotInstance.prototype, require('./instance/locations').mixin);
Object.assign(BotInstance.prototype, require('./instance/events').mixin);
Object.assign(BotInstance.prototype, require('./instance/status').mixin);
Object.assign(BotInstance.prototype, require('./instance/restore').mixin);

module.exports = BotInstance;
