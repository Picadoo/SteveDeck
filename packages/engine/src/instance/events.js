// mineflayer 事件绑定（从 BotInstance.js 抽出）：消息流（actionbar 节流/可点击聊天/缓冲批量）、
// 断线重连挂钩、良性解析错误降噪、踢出致命判定、死亡处理（死亡点/复活指令/死亡返回）。
const logger = require('../utils/logger');
const { isFatalKick, isForgeRequiredKick, isMaintenanceKick, isVersionMismatchKick, extractText } = require('../utils/reconnectPolicy');
const { fml } = require('./forge');
const { isChatBlocked } = require('../utils/chatSafety');
const { interactiveSegments } = require('../utils/chatSegments');
const { KEEP_ALIVE_ERROR, describeTimeout } = require('./connectionHealth');
const { noteThrottle } = require('./reconnectQueue');
const { watchWorldEntities } = require('./worldEntities');

module.exports.mixin = {
    setupEvents() {
        if (!this.bot) return;
        const bot = this.bot;
        const epoch = this._epoch;
        const detachWorldEntities = watchWorldEntities(bot);

        // 优化消息处理逻辑
        const onMessage = (jsonMsg, position) => {
            // 保留 §/§x 颜色与格式码（前端渲染彩色）；尾部 ANSI 清洗对 §motd 无副作用
            const raw = (typeof jsonMsg.toMotd === "function" ? jsonMsg.toMotd() : jsonMsg.toString()).replace(/\u001b\[[0-9;]*m/g, '');
            if (!raw.trim()) return;

            if (position === 'game_info') {
                const abText = raw.replace(/§./gi, '').trim();
                this._actionBar = { text: abText, at: Date.now() };
                if (this.config.settings?.lite || !this.hasWatchers()) return;
                if (abText && abText !== this._lastAbText && Date.now() - (this._lastAbAt || 0) > 1500) {
                    this._lastAbText = abText;
                    this._lastAbAt = Date.now();
                    this.io.to(this._room).to('admin').emit('log', {
                        user: this.config.username, ownerId: this.config.ownerId,
                        msg: raw, // 保留 §色码供前端彩色渲染
                        time: new Date().toLocaleTimeString(),
                        actionbar: true
                    });
                }
                return;
            }

            // 可点击/可悬浮聊天：提取 click(点→执行命令/开链接) / hover(悬浮→展示物品/文字)。
            // 这类通知消息立即作为独立日志发(带 segments,便于前端渲染按钮)，不进 debounce 合并。
            // lite 假人或无人观看时不走 JSON 树提取与直发——一律进缓冲批量记录（recentChat 照常保留）。
            if (!this.config.settings?.lite && this.hasWatchers()) {
                let segments;
                try { segments = interactiveSegments(jsonMsg.json || jsonMsg); } catch (_e) { /* ignore */ }
                if (segments) {
                    this.io.to(this._room).to('admin').emit('log', {
                        user: this.config.username, ownerId: this.config.ownerId,
                        msg: raw, time: new Date().toLocaleTimeString(), chat: true, segments,
                    });
                    return;
                }
            }

            if (this.msgBuffer.length < 16384) {
                this.msgBuffer += `${raw}\n`;
            }
            // 固定窗口批量（首条开窗、到点必发，不随新消息重置——重置式防抖在刷屏服会饿死永不冲刷）：
            // 普通 bot 100ms 近实时；lite 假人 3s——同服几十只假人每只都转发同一条聊天，
            // 是「批量撑在线」场景的广播量大头，拉长合并窗把忙服聊天广播降一个数量级（控制台仍可读）
            if (!this.msgTimeout) {
                const flushDelay = this.config.settings?.lite ? 3000 : 100;
                this.msgTimeout = setTimeout(() => {
                    this.msgTimeout = null;
                    if (!this.msgBuffer) return;
                    this.io.to(this._room).to('admin').emit('log', {
                        user: this.config.username,
                        ownerId: this.config.ownerId,
                        msg: this.msgBuffer.trim(),
                        time: new Date().toLocaleTimeString(),
                        chat: true // 服务器聊天（区别于机器人操作日志）
                    });
                    this.msgBuffer = "";
                }, flushDelay);
            }
        };
        bot.on('message', onMessage);

        const onEnd = () => {
            if (this.bot !== bot) return;
            logger.warn(`[${this.config.username}] 连接已断开`);
            logger.flush();
            if (!this.isExplicitlyQuitting && !this.destroyed) {
                this.uiLog('⚠️ 与服务器连接已断开', { level: 'warn', important: true });
            }
            // 先清理 bot 引用并调度重连，再推送权威离线快照，避免 buildSummary 读到尚未清空的旧 bot 误推 online:true
            this.cleanup(bot);
            this.handleReconnect();
            this.io.to(this._room).to('admin').emit('status', {
                user: this.config.username,
                ownerId: this.config.ownerId,
                online: false
            });
        };
        bot.on('end', onEnd);

        // 解析失败不一定断线，但会使世界数据不完整，影响移动、寻路和交互。
        // 限频提示以避免刷屏；不能把「在线」当作功能正常，也不能承诺无影响。
        let benignParseWarned = false;
        // E10：logger.warn 限频——模组服解析错误风暴可达 20 次/s，逐条落盘一天能写 100MB 日志。
        // 首条照记，之后 60s 窗口内只计数，窗口结束补一条汇总。
        let benignLogWindowStart = 0;
        let benignSuppressed = 0;
        const BENIGN_PARSE_ERR = /varint is too big|PartialReadError|Chunk size is|Read error for|unexpected buffer end/i;
        const onError = (err) => {
            if (this.bot !== bot || this._epoch !== epoch) return;
            const msg = err?.message ? err.message : String(err);
            const heartbeat = KEEP_ALIVE_ERROR.exec(msg);
            if (heartbeat && this._hasSpawned) {
                if (this._lastDisconnectReason && this._lastDisconnectReason.reason !== 'error') return;
                const detail = describeTimeout(this, Number(heartbeat[1]), true);
                this._lastDisconnectReason = { reason: 'timeout', detail };
                logger.warn(`[${this.config.username}] ${detail}`);
                logger.flush();
                this.uiLog(`⚠️ ${detail}`, { level: 'warn', important: true });
                return;
            }
            const isAutoVer = !this.config.version || this.config.version === 'auto';
            if (isAutoVer && /Unsupported protocol version|reading 'minecraftVersion'/i.test(msg)) {
                if (this._versionRetry) return;
                const next = this.pickAutoFallbackVersion(!!this._usingForge);
                if (next) {
                    this._autoVersionOverride = next;
                    this._versionRetry = true;
                    this.uiLog(`⚠️ 服务器返回非标准协议号，自动切换为 ${next} 重连…`);
                    if (!this._versionErrorScheduled) {
                        this._versionErrorScheduled = true;
                        this.pushOneShot(() => {
                            if (this._epoch !== epoch || this.destroyed || this.isExplicitlyQuitting || this.reconnectTimer) {
                                return;
                            }
                            this.cleanup();
                            this.handleReconnect();
                        }, 200);
                    }
                    return;
                }
            }
            if (BENIGN_PARSE_ERR.test(msg)) {
                const now = Date.now();
                if (now - benignLogWindowStart >= 60000) {
                    if (benignSuppressed > 0) {
                        logger.warn(`[${this.config.username}] 过去 60s 内发生 ${benignSuppressed} 条额外数据解析错误`);
                    }
                    benignLogWindowStart = now;
                    benignSuppressed = 0;
                    logger.warn(`[${this.config.username}] 数据解析失败，部分操作可能不可用: ${msg}`);
                } else {
                    benignSuppressed++;
                }
                if (!benignParseWarned) {
                    benignParseWarned = true;
                    this.uiLog('⚠️ 部分服务器数据解析失败，移动、寻路或交互可能不可用；连接在线不代表这些功能正常。');
                }
                return;
            }
            logger.error(`[${this.config.username}] 核心错误:`, msg);
            logger.flush();
            if (!this._lastDisconnectReason && this._hasSpawned) {
                this._lastDisconnectReason = { reason: 'error', detail: String(msg).slice(0, 160) };
            }
            this.uiLog(`连接出错: ${msg}`, { level: 'error', important: true });
            // 若错误发生在进服（spawn）之前（如微软正版令牌网络刷新失败、握手中断且未触发 end），
            // 兜底调度一次重连；若紧接着收到 'end' 或成功 spawn，cleanup() 会清理此定时器避免重复重连。
            if (!this._hasSpawned && !this.destroyed && !this.isExplicitlyQuitting && !this._preSpawnErrTimer && !this.reconnectTimer) {
                const retryMs = this._preSpawnErrDelayMs ?? 2500;
                this._preSpawnErrTimer = setTimeout(() => {
                    this._preSpawnErrTimer = null;
                    if (this._epoch !== epoch || this._hasSpawned || this.destroyed || this.isExplicitlyQuitting || this.reconnectTimer) {
                        return;
                    }
                    logger.warn(`[${this.config.username}] 连接尚未建立即中断，触发自动重连`);
                    logger.flush();
                    this.uiLog('⚠️ 连接尚未建立即中断，触发自动重连…', { level: 'warn', important: true });
                    this.cleanup();
                    this.handleReconnect();
                }, retryMs);
                this._preSpawnErrTimer.unref?.();
            }
        };
        bot.on('error', onError);

        // 解析踢出原因：命中"不可恢复"关键词则标记，handleReconnect 据此停止重连（避免无意义重连）
        const onKicked = (reason) => {
            const text = extractText(reason).replace(/§./gi, '').trim();
            noteThrottle(this, text);
            logger.warn(`[${this.config.username}] 被踢出: ${text || '(无原因)'}`);
            logger.flush();
            this._lastDisconnectReason = { reason: 'kick', detail: text || '被服务器踢出' };
            // kind 是结构化事件标记：UI 桌面通知按它识别（不再靠匹配中文文案——改文案曾会静默弄哑通知）
            this.io.to(this._room).to('admin').emit('log', {
                user: this.config.username, ownerId: this.config.ownerId,
                msg: `被服务器踢出: ${text || '(无原因)'}`, time: new Date().toLocaleTimeString(),
                level: 'warn',
                kind: 'kick',
                important: true,
            });
            this.notifyEvent('kick', `被服务器踢出：${text || '(无原因)'}`);
            // 维护型（白名单类）优先：降级为低频重试而非永久停止——服务器维护重启时临时开
            // 白名单极常见，维护结束 bot 应自己回来。
            // 其次：若原版直连被 Forge 拒收（例如代理服在 ping 阶段隐藏了 modinfo），自动切换为
            // Forge 模式快速重连一次；若开启 Forge 后仍被踢出则按致命断开停止。
            const isAutoVer = !this.config.version || this.config.version === 'auto';
            const kickedHintVer = isAutoVer && isVersionMismatchKick(reason)
                ? (() => {
                    const hinted = fml.resolveVersionFromText(text);
                    if (hinted && !this._triedAutoVersions?.has(hinted)) return hinted;
                    return (this._triedAutoVersions?.size ?? 0) < 4
                        ? this.pickAutoFallbackVersion(!!this._usingForge)
                        : null;
                })()
                : null;
            if (isMaintenanceKick(reason)) {
                this._maintenanceKick = true;
            } else if (isForgeRequiredKick(reason) && !this._usingForge && !this._forgeFallbackTried) {
                this._forgeFallbackTried = true;
                this._autoForge = true;
                this._forgeRetry = true;
                this.uiLog('🔍 检测到服务器需要 Forge/FML，正在自动切换为 Forge 模式重连…');
            } else if (kickedHintVer) {
                this._autoVersionOverride = kickedHintVer;
                this._versionRetry = true;
                this.uiLog(`🔎 从服务器提示识别到版本不匹配，自动切换为 ${kickedHintVer} 重连…`);
            } else if (isFatalKick(reason)) {
                this._fatalReason = text || '不可恢复的断开';
            }
        };
        bot.on('kicked', onKicked);

        // 自动复活：mineflayer 默认死亡即自动重生（无需手动）。此处仅记录可见日志，
        // 并在复活后按需执行回点指令（多世界 RPG 服死亡会回主城，用 /back、/spawn 等返回）。
        const onDeath = () => {
            this._recentDeathAt = Date.now();
            this.io.to(this._room).to('admin').emit('log', {
                user: this.config.username, ownerId: this.config.ownerId,
                msg: '机器人死亡，正在自动复活…', time: new Date().toLocaleTimeString(),
                kind: 'death'
            });
            this.notifyEvent('death', '死亡，正在自动复活');
            // 捕获死亡点（用最后一次存活坐标——death 时 entity 常已失效）：供「死亡返回」与脚本变量 {deathX/Y/Z}
            const dp = this._lastAlivePos;
            if (dp) {
                this._deathPos = dp;
                this._scriptVars = this._scriptVars || {};
                this._scriptVars.deathX = Math.round(dp.x);
                this._scriptVars.deathY = Math.round(dp.y);
                this._scriptVars.deathZ = Math.round(dp.z);
                this.io.to(this._room).to('admin').emit('log', {
                    user: this.config.username, ownerId: this.config.ownerId,
                    msg: `已记录死亡点 ${Math.round(dp.x)}, ${Math.round(dp.y)}, ${Math.round(dp.z)}`,
                    time: new Date().toLocaleTimeString()
                });
            }
            const respawnCmd = this.config.settings?.respawnCommand?.trim();
            if (respawnCmd) {
                const epoch = this._epoch;
                this.pushOneShot(() => {
                    if (this._epoch !== epoch || !this.bot) return;
                    // API-1：复活指令也过安全过滤（防有人把 /op 之类塞进 respawnCommand 绕过唯一防线）
                    if (isChatBlocked(respawnCmd)) {
                        logger.warn(`[${this.config.username}] 复活指令被安全过滤拦截，已跳过: ${respawnCmd}`);
                        return;
                    }
                    this.bot.chat(respawnCmd);
                    this.io.to(this._room).to('admin').emit('log', {
                        user: this.config.username, ownerId: this.config.ownerId,
                        msg: `复活后执行: ${respawnCmd}`, time: new Date().toLocaleTimeString()
                    });
                }, 1500);
            }
            // 死亡返回：开关开启且有死亡点 → 等重生+复活指令(若有)生效后，寻路走回死亡点。
            // 模组服寻路可能因 varint 失败（本期不优化）；走不到不卡死（move 只设目标，后台寻路）。
            // 互斥：追怪激活且会自己回区时让位——否则两边各设一次寻路目标（2s 回区、3.5s 回死亡点）互相覆盖来回抖。
            const hunterWillReturn = this.mobHunterTask?.active &&
                this.mobHunterTask.autoReturnOnDeath && !this.mobHunterTask.stopOnDeath;
            if (this.config.settings?.returnOnDeath && dp && hunterWillReturn) {
                this.io.to(this._room).to('admin').emit('log', {
                    user: this.config.username, ownerId: this.config.ownerId,
                    msg: '追怪运行中，死亡返回让位给追怪的回区逻辑', time: new Date().toLocaleTimeString()
                });
            } else if (this.config.settings?.returnOnDeath && dp) {
                const epoch = this._epoch;
                this.pushOneShot(() => {
                    if (this._epoch !== epoch || !this.bot?.entity) return;
                    this.io.to(this._room).to('admin').emit('log', {
                        user: this.config.username, ownerId: this.config.ownerId,
                        msg: `正在返回死亡点 ${Math.round(dp.x)}, ${Math.round(dp.y)}, ${Math.round(dp.z)}…`,
                        time: new Date().toLocaleTimeString()
                    });
                    this.move(dp.x, dp.y, dp.z);
                }, 3500); // 等重生 + respawnCommand(1.5s) + 服务器传送
            }
        };
        bot.on('death', onDeath);

        // 群组服（BungeeCord/Velocity）子服重启送回大厅 / 跨世界切图时 TCP 不断开，仅重发 spawn：
        // 跳过首登与死亡 8 秒内的正常复活，按需执行回服指令并续跑循环脚本。
        let firstSpawnSeen = false;
        const onSpawn = () => {
            if (this.bot !== bot || this._epoch !== epoch) return;
            if (!firstSpawnSeen) {
                firstSpawnSeen = true;
                return;
            }
            this._worldEpoch = (this._worldEpoch || 0) + 1;
            this._signScanCache = null;
            this._itemTotals = null;
            const worldEpoch = this._worldEpoch;
            this.stopLightWalk?.();
            if (this._manualControlActive) {
                this._manualControlStates?.clear();
                this._manualControlActive = false;
                this.stopRawMove?.();
                try { bot.clearControlStates?.(); } catch {}
            }
            this.bodyBusy = 0;
            this._lastStatusSig = null;
            this._autoGuiStack = [];
            this._autoGuiIntent = null;
            this._manualGuiUntil = 0;
            if (Date.now() - (this._recentDeathAt || 0) < 8000) return;
            this._lastAlivePos = null;
            this.wakePhysics?.();

            const rejoinCmd = this.config.settings?.rejoinCommand?.trim();
            if (rejoinCmd && Date.now() - (this._lastRejoinAt || 0) >= 30_000) {
                this._lastRejoinAt = Date.now();
                this.pushOneShot(() => {
                    if (this._epoch !== epoch || this._worldEpoch !== worldEpoch || this.bot !== bot) return;
                    if (isChatBlocked(rejoinCmd)) {
                        logger.warn(`[${this.config.username}] 切服指令被安全过滤拦截，已跳过: ${rejoinCmd}`);
                        return;
                    }
                    try {
                        this.bot.chat(rejoinCmd);
                        this.uiLog(`🔄 检测到切服/回大厅，自动执行: ${rejoinCmd}`);
                    } catch (_e) { /* ignore */ }
                }, 2500);
            }

            const activeScript = this.config.settings?.activeScript;
            if (activeScript && this._scripts?.[activeScript] && this._runningScript == null) {
                this.pushOneShot(() => {
                    if (this._epoch !== epoch || this._worldEpoch !== worldEpoch || this.bot !== bot || this._runningScript != null) return;
                    if (this._scripts?.[activeScript]) {
                        logger.info(`[${this.config.username}] 切服后恢复循环脚本: ${activeScript}`);
                        this.startScript(activeScript);
                    }
                }, 4000);
            }
        };
        bot.on('spawn', onSpawn);

        // 提供给 cleanup()：先摘掉我们自己的核心监听（尤其是 onEnd），再让 mineflayer 触发内部 'end' 清理
        // （清除 physics 20Hz 定时器等），避免 removeAllListeners() 误杀 mineflayer 内部清理回调。
        this._detachCoreEvents = () => {
            detachWorldEntities?.();
            bot.removeListener('message', onMessage);
            bot.removeListener('end', onEnd);
            bot.removeListener('error', onError);
            bot.removeListener('kicked', onKicked);
            bot.removeListener('death', onDeath);
            bot.removeListener('spawn', onSpawn);
        };
    },
};
