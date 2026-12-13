/**
 * 支持：顺序执行、条件判断（含 && || !）、循环、子脚本调用（带参数）、触发器、变量插值
 */
const { goals } = require('mineflayer-pathfinder');
const { findMatchingSlot, slotText } = require('../utils/guiMatch'); // 条件求值 gui_has/gui_slot_has 用
const { buildActions, ALL } = require('./scriptActions');
const { compare, evalBoolExpr } = require('../utils/scriptExpr'); // 布尔表达式求值 + 比较（纯逻辑，见该文件）
const scriptVars = require('../utils/scriptVars'); // 变量插值 + 安全数学求值（纯逻辑，有单测）
const { validatePattern } = require('../utils/safePattern'); // 用户正则的 ReDoS 防护（与消息监听同一道闸）
const { createStepExecutor } = require('../utils/scriptFlow'); // 控制流执行器（纯逻辑依赖注入，有单测）
const { parseCondAtom } = require('../utils/scriptCond'); // 条件叶子解析（纯逻辑，有单测）
const { shouldTrigger: sharedShouldTrigger } = require('../utils/scriptTrigger'); // 触发器判定（时间/状态注入，有单测）
const { ServerEvents, validateConditionSyntax } = require('@mcbot/protocol');
const { sleep, waitForBotEvent } = require('../utils/scriptWait');

const MAX_CALL_DEPTH = 5;
const GOTO_TIMEOUT = 60000;
const SPAWN_TIMEOUT = 30000;
const GUI_WAIT_MS = 800;
const GUI_POLL_MS = 200;
const GUI_MAX_WAIT = 5000;
const GUI_RESPONSE_MS = 10000;
const WAIT_UNTIL_POLL = 500;
const MAX_TOTAL_STEPS = 100000;  // 单次脚本运行总步数上限（死循环保险）
const scriptCleanups = new WeakMap();

module.exports = (botInstance) => {
    scriptCleanups.get(botInstance)?.();
    const bot = botInstance.bot;
    const epoch = botInstance._epoch;
    const connection = botInstance._connEpoch;
    let disposed = false;
    let currentRun = null;
    let pendingUrgent = null;
    let varsTimer = null;
    let triggerTimer = null;
    const current = () => !disposed && botInstance.bot === bot && botInstance._epoch === epoch
        && botInstance._connEpoch === connection;
    const online = () => current() && !!bot.entity && !bot._client?.ended && !botInstance.destroyed
        && !botInstance._cleaningUp && !botInstance.isExplicitlyQuitting && botInstance._hasSpawned !== false;

    botInstance._scripts = Object.create(null);
    botInstance._runningScript = null;
    botInstance._preempting = false;
    botInstance._triggerTimer = null;
    botInstance._varsEmitTimer = null;
    botInstance._scriptVars = {};
    botInstance._scheduleFired = {};   // "HH:MM" -> dateStringYMD
    botInstance._lastChatTrigger = null;
    botInstance._lastHealthForTrigger = undefined;
    botInstance._justDamaged = null;
    botInstance._justRespawned = false;
    botInstance._lastVarsEmit = 0;

    const MAX_TRACE = 40;
    const formatClock = (d) =>
        `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    const resetRuntime = (name, status, draft = false) => {
        botInstance._scriptRuntime = {
            name: String(name || ''),
            status,
            draft: !!draft,
            startedAt: status === 'running' ? Date.now() : null,
            finishedAt: null,
            path: null,
            action: null,
            loopIter: 0,
            error: null,
            trace: [],
        };
    };
    resetRuntime('', 'stopped', false);

    const emitLog = (msg) => {
        if (current()) botInstance.uiLog(`[脚本] ${msg}`);
    };

    const emitStatus = (name, status, detail) => {
        botInstance.io.to(botInstance._room).to('admin').emit(ServerEvents.SCRIPT_STATUS, {
            user: bot.username, ownerId: botInstance.config.ownerId,
            name, status, detail
        });
    };

    const emitProgress = (path, action, loopIter) => {
        const pathStr = String(path);
        const rt = botInstance._scriptRuntime;
        if (rt) {
            rt.path = pathStr;
            rt.action = action;
            rt.loopIter = loopIter;
            rt.trace.push({ path: pathStr, action, status: 'ok', at: Date.now(), loopIter });
            if (rt.trace.length > MAX_TRACE) rt.trace.shift();
        }
        botInstance.io.to(botInstance._room).to('admin').emit(ServerEvents.SCRIPT_PROGRESS, {
            user: bot.username, ownerId: botInstance.config.ownerId,
            path, action, loopIter
        });
    };

    const emitError = (path, action, message) => {
        const pathStr = String(path);
        const rt = botInstance._scriptRuntime;
        if (rt) {
            rt.error = { path: pathStr, action, message, time: formatClock(new Date()) };
            const last = rt.trace[rt.trace.length - 1];
            if (last && last.path === pathStr && last.action === action && last.status === 'ok') {
                last.status = 'error';
                last.detail = message;
            } else {
                rt.trace.push({ path: pathStr, action, status: 'error', at: Date.now(), detail: message });
                if (rt.trace.length > MAX_TRACE) rt.trace.shift();
            }
        }
        botInstance.io.to(botInstance._room).to('admin').emit(ServerEvents.SCRIPT_ERROR, {
            user: bot.username, ownerId: botInstance.config.ownerId,
            path, action, message
        });
    };

    const sendVars = () => {
        if (!current()) return;
        if (varsTimer) {
            clearTimeout(varsTimer);
            varsTimer = botInstance._varsEmitTimer = null;
        }
        botInstance._lastVarsEmit = Date.now();
        botInstance.io.to(botInstance._room).to('admin').emit(ServerEvents.SCRIPT_VARS, {
            user: bot.username, ownerId: botInstance.config.ownerId,
            vars: { ...botInstance._scriptVars }
        });
    };
    // 节流 300ms，但不丢尾帧：窗口内的连续变更在窗口结束时补发最终值。
    // 旧实现窗口内直接 return——脚本快速连改变量（set_var×N/循环计数）后若不再变更，
    // 前端变量面板会永远停在第一帧旧值（live-test 端到端抓到的真实 bug）。
    const emitVars = () => {
        if (!current()) return;
        const since = Date.now() - botInstance._lastVarsEmit;
        if (since < 300) {
            if (!varsTimer) {
                varsTimer = botInstance._varsEmitTimer = setTimeout(sendVars, 300 - since);
            }
            return;
        }
        sendVars();
    };

    // ==================== 变量插值（实现在 utils/scriptVars.js，有单测） ====================
    const getVar = (name) => botInstance._scriptVars[name];
    const resolveVars = (str) => scriptVars.resolveVars(str, getVar);
    const resolveStep = (step) => scriptVars.resolveStep(step, getVar);
    const evalMath = (expr) => scriptVars.evalMath(expr, getVar);

    // ==================== 通用轮询等待 ====================
    async function pollUntil(fn, timeout, ctx) {
        const end = Date.now() + timeout;
        while (Date.now() < end && !ctx.aborted && online()) {
            if (fn()) return true;
            await sleep(Math.min(WAIT_UNTIL_POLL, end - Date.now()), ctx);
        }
        return false;
    }

    // ==================== 等待聊天（支持正则捕获） ====================
    async function waitForChat(pattern, isRegex, timeout, ctx) {
        let regex = null;
        if (isRegex) {
            const validation = validatePattern(pattern);
            if (!validation.ok) {
                emitLog(`wait_chat 正则被拒绝（${validation.error}），按纯文本匹配`);
            } else {
                try { regex = new RegExp(pattern); } catch (_e) {}
            }
        }
        const result = await waitForBotEvent(bot, 'message', ctx, timeout, (jsonMsg) => {
            const text = jsonMsg.toString().replace(/§./gi, '');
            if (!regex) return text.includes(pattern) && { text, groups: null };
            const match = text.match(regex);
            return match && { text, groups: Array.from(match) };
        });
        if (ctx.aborted || result === undefined) throw new Error('聊天等待已取消');
        return result;
    }

    // ==================== 条件解析（支持 && || ! 括号） ====================
    function evalCondition(cond) {
        if (!online()) return false;
        if (typeof cond === 'boolean') return cond;
        if (cond == null || !String(cond).trim()) throw new Error('缺少条件表达式');
        try {
            const resolved = resolveVars(String(cond)).trim();
            if (resolved === 'always') return true;
            if (validateConditionSyntax(resolved)) {
                emitLog(`无效条件: ${resolved}`);
                return false;
            }
            return evalExpr(resolved);
        } catch (_e) {
            emitLog(`条件解析失败: ${cond}`);
            return false;
        }
    }

    // 布尔表达式求值（&& || ! 括号）抽到 utils/scriptExpr.js（纯逻辑，可单测）；
    // 叶子求值 evalAtom 仍是本闭包函数（依赖 bot 运行时状态），作为回调传入。
    function evalExpr(s) {
        return evalBoolExpr(s, evalAtom);
    }

    // 叶子条件 = 解析（utils/scriptCond.js，纯逻辑有单测）+ 执行（此处，读 bot 运行时状态）
    function evalAtom(c) {
        if (c === 'always') return true;
        const p = parseCondAtom(c);
        if (!p) throw new Error(`未知条件: ${c}`);
        switch (p.kind) {
            case 'health': return compare(bot.health, p.op, p.value);
            case 'food': return compare(bot.food, p.op, p.value);
            case 'inventory_full':
                return bot.inventory.slots.filter((s, i) => i >= 9 && i <= 44 && !s).length === 0;
            case 'inventory_has':
                return bot.inventory.items().some(item => item.name.toLowerCase().includes(p.name));
            case 'inventory_count': {
                const total = bot.inventory.items()
                    .filter(item => item.name.toLowerCase().includes(p.name))
                    .reduce((sum, item) => sum + item.count, 0);
                return compare(total, p.op, p.value);
            }
            case 'players_nearby': return hasNearbyPlayers();
            case 'no_players_nearby': return !hasNearbyPlayers();
            case 'holding': return !!bot.heldItem?.name.toLowerCase().includes(p.name);
            case 'gui_open': return !!bot.currentWindow;
            case 'gui_closed': return !bot.currentWindow;
            case 'gui_has':
                // 同时搜 name + lore，菜单按钮关键信息常在 lore 里；界面没开 = 条件不成立
                return !!bot.currentWindow && findMatchingSlot(bot.currentWindow.slots, p.name, { matchLore: true }) >= 0;
            case 'gui_slot_has': {
                if (!bot.currentWindow) return false;
                const item = bot.currentWindow.slots[p.slot];
                return !!item && slotText(item, true).includes(p.name);
            }
            case 'alive': return bot.health > 0;
            case 'dead': return bot.health <= 0;
            case 'var': {
                const varVal = botInstance._scriptVars[p.name];
                // 相等/不等按「字符串形态」宽松比较：脚本变量常是字符串 "5" 与字面量 5 混比，
                // 转字符串再 === 既保留原来的宽松意图，又避免 == 的隐式转换陷阱（NaN/null/布尔等）。
                if (p.op === '==' || p.op === '=') return String(varVal) === String(p.value);
                if (p.op === '!=') return String(varVal) !== String(p.value);
                const aNum = Number(varVal), bNum = Number(p.value);
                if (!Number.isNaN(aNum) && !Number.isNaN(bNum)) return compare(aNum, p.op, bNum);
                return false;
            }
            default: return false;
        }
    }

    function hasNearbyPlayers() {
        return Object.values(bot.entities).some(e =>
            e.type === 'player' && e.username !== bot.username &&
            bot.entity.position.distanceTo(e.position) <= 16
        );
    }

    // ==================== GUI 智能等待 ====================
    async function waitForGuiReady(ctx, win = bot.currentWindow) {
        if (!win) return false;
        const world = botInstance._worldEpoch;
        let lastSlotHash = '';
        let stableCount = 0;
        const startTime = Date.now();

        while (Date.now() - startTime < GUI_MAX_WAIT) {
            if (ctx.aborted || !online() || bot.currentWindow !== win || botInstance._worldEpoch !== world) return false;
            const currentHash = win.slots
                .map(item => item ? `${item.name}:${item.count}:${slotText(item, true)}` : '_').join('|');
            if (currentHash === lastSlotHash) {
                stableCount++;
                if (stableCount >= 2) return true;
            } else {
                stableCount = 0;
                lastSlotHash = currentHash;
            }
            await sleep(GUI_POLL_MS, ctx);
        }
        return false;
    }

    // 寻路助手：带超时（实现抽到 utils/gotoWithTimeout 供 automine/window_gui 复用，
    // 修「不可达目标裸 goto 永久挂起」族 bug；此处保留旧签名做薄包装）。
    const sharedGotoWithTimeout = require('../utils/gotoWithTimeout');
    async function gotoWithTimeout(goal, timeoutMs, opts) {
        const ms = timeoutMs && timeoutMs > 0 ? timeoutMs : GOTO_TIMEOUT;
        return sharedGotoWithTimeout(bot, goal, ms, { botInstance, signal: currentRun?.signal, ...(opts || {}) });
    }

    // ==================== 动作执行器（实现拆到 scriptActions/ 目录，按域分文件） ====================
    // 每个动作是 (deps, step, ctx) 的依赖注入函数，deps 在此组装；递归入口（executeAction/executeSteps）
    // 用箭头包一层 late-binding——goto_location 回放到达脚本、deposit/return_home 内部转 goto_location。
    const actionDeps = {
        bot, botInstance, goals,
        emitLog, emitVars,
        sleep: (ms, ctx = currentRun) => sleep(ms, ctx),
        pollUntil, waitForChat, waitForGuiReady, gotoWithTimeout,
        evalMath, evalCondition,
        executeAction: (step, ctx) => executeAction(step, ctx),
        executeSteps: (steps, ctx, path) => executeSteps(steps, ctx, path),
        MAX_CALL_DEPTH, SPAWN_TIMEOUT, GUI_WAIT_MS,
    };
    const actions = buildActions(actionDeps);
    actions.wait_chat = (step, ctx) => {
        const captures = Object.create(null);
        return ALL.wait_chat({
            ...actionDeps,
            botInstance: { _scriptVars: captures },
            emitLog: (message) => { if (!ctx.aborted) emitLog(message); },
            emitVars: () => {
                if (ctx.aborted) return;
                for (const [key, value] of Object.entries(captures)) botInstance._scriptVars[key] = value;
                emitVars();
            },
        }, step, ctx);
    };
    // 保留分发表入口，协议适配新增动作可更新入口而无需终止正在挂机的脚本。
    botInstance._scriptActions = actions;

    const GUI_INTENT_ACTIONS = new Set([
        'interact',
        'click_slot',
        'close_gui',
        'find_and_click_slot',
        'deposit',
        'use_item',
        'chat',
        'cmd',
        'mod_key',
        'mod_click',
        'mod_refresh',
        'dragoncore_key',
    ]);

    async function executeAction(rawStep, ctx) {
        if (ctx.aborted || !online()) return;
        const step = resolveStep(rawStep);     // 所有 string 字段先解析变量
        const action = step.do;
        if (action === 'wait_until') step.cond = rawStep.cond ?? rawStep.condition;
        const fn = actions[action];
        if (!fn) { emitLog(`未知动作: ${action}`); return; }
        if (GUI_INTENT_ACTIONS.has(action) && typeof botInstance.withAutoGui === 'function') {
            const label = `脚本：${ctx.name}`;
            const world = botInstance._worldEpoch;
            botInstance.markAutoGuiIntent?.(label, GUI_RESPONSE_MS);
            const intent = botInstance._autoGuiIntent;
            try {
                await botInstance.withAutoGui(label, () => ctx.aborted ? undefined : fn(step, ctx));
            } finally {
                if (intent && intent === botInstance._autoGuiIntent && !ctx.aborted && world === botInstance._worldEpoch) {
                    intent.until = Date.now() + GUI_RESPONSE_MS;
                }
            }
            return;
        }
        await fn(step, ctx);
    }


    // ==================== 步骤执行器（控制流实现在 utils/scriptFlow.js，语义有单测） ====================
    const executeSteps = createStepExecutor({
        maxCallDepth: MAX_CALL_DEPTH,
        maxTotalSteps: MAX_TOTAL_STEPS,
        botAlive: online,
        isBodyBusy: () => !!botInstance.isBodyBusy?.(),
        evalCondition,
        resolveVars,
        getScript: (name) => botInstance._scripts[name],
        getVar: (k) => botInstance._scriptVars[k],
        setVar: (k, v) => { botInstance._scriptVars[k] = v; },
        deleteVar: (k) => { delete botInstance._scriptVars[k]; },
        executeAction: (step, ctx) => executeAction(step, ctx),
        emitLog, emitProgress, emitError, emitVars,
        sleep,
    });

    // ==================== 脚本运行入口 ====================
    function tryStartScript(name, opts = {}) {
        return startRun(name, { manual: true, temporary: opts?.temporary === true });
    }

    function startRun(name, opts = {}) {
        if (!online()) return { success: false, error: '机器人需在线才能运行脚本' };
        if (botInstance._runningScript || pendingUrgent) {
            const error = '已有脚本在运行，请先停止';
            emitLog(error);
            if (!opts.inline) emitStatus(name, 'rejected', '已有脚本在运行');
            return { success: false, error };
        }
        const script = opts.inline || (typeof name === 'string' && Object.hasOwn(botInstance._scripts, name)
            ? botInstance._scripts[name] : null);
        if (!Array.isArray(script?.steps)) {
            const error = `脚本不存在: ${name}`;
            emitLog(error);
            return { success: false, error };
        }

        const controller = new AbortController();
        const ctx = {
            name, callDepth: 0, totalSteps: 0, loopIter: 0, urgent: !!opts.urgent, temporary: !!opts.temporary,
            signal: controller.signal,
            isCurrent: () => current() && botInstance._runningScript === ctx,
            get aborted() { return controller.signal.aborted || !ctx.isCurrent() || !online(); },
            set aborted(value) {
                if (!value || controller.signal.aborted) return;
                controller.abort();
                if (!ctx.isCurrent() || botInstance._manualControlActive || botInstance._activeLightWalk
                    || (botInstance._pathfinderLoaded && bot.pathfinder?.goal)) return;
                try { botInstance.clearPathfinderGoal ? botInstance.clearPathfinderGoal() : bot.pathfinder?.setGoal(null); } catch (_e) {}
                try { bot.clearControlStates(); } catch (_e) {}
            },
        };
        currentRun = botInstance._runningScript = ctx;
        if (opts.manual && !ctx.temporary && script.loop === true) {
            botInstance.config.settings ??= {};
            const settings = botInstance.config.settings;
            const previous = settings.activeScript;
            settings.activeScript = name;
            try {
                botInstance.saveConfig?.();
            } catch (error) {
                settings.activeScript = previous;
                currentRun = botInstance._runningScript = null;
                return { success: false, error: error.message };
            }
        }
        resetRuntime(name, 'running', opts.draft);
        const cancelTemporary = () => controller.abort();
        if (ctx.temporary) bot.once('spawn', cancelTemporary);
        void runScript(script, ctx, opts).finally(() => {
            if (ctx.temporary) bot.removeListener('spawn', cancelTemporary);
        });
        return { success: true };
    }

    async function runScript(script, ctx, opts) {
        const { name } = ctx;
        const detail = opts.draft ? 'draft' : undefined;
        try {
            emitStatus(name, 'running', detail);
            emitLog(opts.inline ? `执行: ${name}` : `启动脚本: ${name}`);
            const doLoop = script.loop === true;
            const loopDelay = Math.max(0, Number(script.loopDelay) || Number(script.delay) || 0) * 1000;
            let fastSpinCount = 0;
            let lastSpinWarnAt = 0;

            do {
                // 每轮归零步数：熔断语义是「单轮 10 万步=疑似死循环」。不归零的话 100 步/轮的
                // 24/7 循环挂机脚本累计约 3 小时就被误杀——恰好砸中无人值守核心场景。
                ctx.totalSteps = 0;
                const iterStart = Date.now();
                await executeSteps(script.steps || [], ctx);
                if (ctx.aborted) break;
                if (doLoop) {
                    if (loopDelay > 0) {
                        emitLog(`循环等待 ${loopDelay / 1000}秒...`);
                        await sleep(loopDelay, ctx);
                        fastSpinCount = 0;
                    } else {
                        // 始终让出至少一个宏任务切片，防止空/全禁用/纯同步脚本锁死整个 Node 事件循环
                        await sleep(0, ctx);
                        if (ctx.aborted) break;
                        const elapsed = Date.now() - iterStart;
                        if (elapsed < 15) {
                            fastSpinCount++;
                            if (fastSpinCount >= 3) {
                                const backoff = Math.min(1000, 50 * 2 ** Math.min(fastSpinCount - 3, 5));
                                if (Date.now() - lastSpinWarnAt >= 10000) {
                                    lastSpinWarnAt = Date.now();
                                    emitLog('循环间隔为 0 且无有效耗时步骤，已自动节流防卡死');
                                }
                                await sleep(backoff, ctx);
                            }
                        } else {
                            fastSpinCount = 0;
                        }
                    }
                }
            } while (doLoop && !ctx.aborted);

        } catch (err) {
            if (ctx.aborted) return;
            emitLog(`脚本异常终止: ${err.message}`);
            emitError('-', '-', err.message);
        } finally {
            if (ctx.isCurrent()) {
                if (varsTimer) sendVars();
                botInstance._scriptRuntime.status = 'stopped';
                botInstance._scriptRuntime.finishedAt = Date.now();
                currentRun = botInstance._runningScript = null;
                emitStatus(name, 'stopped', detail);
                if (!opts.inline) emitLog(`脚本结束: ${name}`);
                if (pendingUrgent?.running === ctx) {
                    const { name: urgentName, script: urgentScript } = pendingUrgent;
                    cancelPreemption();
                    if (online() && botInstance._scripts[urgentName] === urgentScript && urgentScript.enabled !== false) {
                        startRun(urgentName, { urgent: true });
                    }
                }
            }
        }
    }

    // ==================== 触发器系统 ====================
    // 保命触发器：低血量/受伤是「现在不处理就死」的事件，允许抢占运行中的脚本——
    // 否则挂着农场循环脚本时，「低血量自动回家」这类脚本在最需要它的场景反而永远不触发。
    const URGENT_TRIGGERS = new Set(['health_below', 'damage']);

    function cancelPreemption() {
        clearTimeout(pendingUrgent?.timer);
        pendingUrgent = null;
        if (!disposed) botInstance._preempting = false;
    }

    function preemptThenRun(name, script, running) {
        const timer = setTimeout(() => {
            cancelPreemption();
            emitLog(`当前脚本未能及时停止，保命脚本「${name}」本次放弃`);
        }, 5000);
        pendingUrgent = { name, script, running, timer };
        botInstance._preempting = true;
        running.aborted = true;
    }

    function checkTriggers() {
        if (!online() || pendingUrgent) return;
        const running = botInstance._runningScript;
        if (running && (running !== currentRun || running.urgent || running.aborted)) return;
        const entries = Object.entries(botInstance._scripts);
        for (const urgent of running ? [true] : [true, false]) {
            for (const [name, script] of entries) {
                const { trigger } = script;
                if (script.enabled === false || !trigger || trigger.type === 'manual' || name === running?.name) continue;
                if (URGENT_TRIGGERS.has(trigger.type) !== urgent) continue;
                try {
                    if (!shouldTrigger(name, trigger)) continue;
                } catch (_e) { continue; }
                if (running) {
                    emitLog(`保命触发器 ${name} (${trigger.type}) 抢占当前脚本「${running.name}」`);
                    preemptThenRun(name, script, running);
                } else {
                    emitLog(`触发器激活: ${name} (${trigger.type})`);
                    startRun(name, { urgent });
                }
                return;
            }
        }
    }

    // 触发器判定实现在 utils/scriptTrigger.js（时间/状态注入，有单测）；这里只提供 bot 探针。
    const triggerProbe = {
        health: () => bot.health,
        food: () => bot.food,
        playersNearby: () => hasNearbyPlayers(),
        hostileNearby: (dist) => Object.values(bot.entities).some(e =>
            e && e !== bot.entity && e.position && /hostile/i.test(String(e.kind || '')) &&
            bot.entity.position.distanceTo(e.position) <= dist
        ),
        inventoryFull: () => bot.inventory.slots.filter((s, i) => i >= 9 && i <= 44 && !s).length === 0,
    };
    function shouldTrigger(name, trigger) {
        return sharedShouldTrigger(trigger, name, { now: new Date(), state: botInstance, probe: triggerProbe });
    }

    // 触发器索引：仅当存在自动触发脚本时才开启 2s 轮询定时器；仅当存在 chat_match 脚本时才在每条聊天中解析字符串。
    let hasAutoTriggers = false;
    let chatTriggerPatterns = [];
    function clearTriggerTimer() {
        if (!triggerTimer) return;
        clearInterval(triggerTimer);
        const index = botInstance.timers?.indexOf(triggerTimer) ?? -1;
        if (index >= 0) botInstance.timers.splice(index, 1);
        if (botInstance._triggerTimer === triggerTimer) botInstance._triggerTimer = null;
        triggerTimer = null;
    }

    const refreshTriggerIndex = () => {
        let auto = false;
        const chatPats = [];
        for (const script of Object.values(botInstance._scripts || {})) {
            if (script?.enabled === false) continue;
            const trig = script?.trigger;
            if (!trig || trig.type === 'manual') continue;
            auto = true;
            if (trig.type === 'chat_match') {
                const pat = trig.pattern || trig.value;
                if (pat) chatPats.push(pat);
            }
        }
        hasAutoTriggers = auto;
        chatTriggerPatterns = chatPats;
        if (hasAutoTriggers && !triggerTimer) {
            triggerTimer = botInstance._triggerTimer = setInterval(checkTriggers, 2000);
            botInstance.timers = botInstance.timers || [];
            botInstance.timers.push(triggerTimer);
        } else if (!hasAutoTriggers) clearTriggerTimer();
    };

    const onChatForTrigger = (jsonMsg) => {
        if (!current() || chatTriggerPatterns.length === 0) return;
        try {
            const raw = jsonMsg.toString().replace(/§./gi, '');
            for (const pat of chatTriggerPatterns) {
                if (raw.includes(pat)) {
                    botInstance._lastChatTrigger = { pattern: pat, time: Date.now() };
                }
            }
        } catch (_e) {}
    };

    const onRespawnForTrigger = () => { if (current()) botInstance._justRespawned = true; };

    // damage 触发器：health 事件里对比上一次血量，下降即置受伤标记（重生回血/吃东西不会触发）
    const onHealthForTrigger = () => {
        if (!current()) return;
        const prev = botInstance._lastHealthForTrigger;
        botInstance._lastHealthForTrigger = bot.health;
        if (typeof prev === 'number' && bot.health < prev) botInstance._justDamaged = Date.now();
    };

    bot.on('message', onChatForTrigger);
    bot.on('respawn', onRespawnForTrigger);
    bot.on('health', onHealthForTrigger);

    // ==================== 公开 API ====================
    const saveScriptFn = (script, silent) => {
        if (!current()) return { success: false, error: '机器人已离线' };
        if (!script?.name) return { success: false, error: '脚本缺少名称' };
        if (!script.steps || !Array.isArray(script.steps)) return { success: false, error: '脚本缺少 steps' };
        botInstance._scripts[script.name] = script;
        refreshTriggerIndex();
        if (!silent) emitLog(`脚本已保存: ${script.name}`);
        return { success: true };
    };
    botInstance.saveScript = saveScriptFn;

    const preloadScriptsFn = (scripts) => {
        // 批量灌入用户脚本库（供 run_script 子脚本调用）
        if (!current() || !scripts || typeof scripts !== 'object') return;
        botInstance._scripts = Object.create(null);
        for (const [name, s] of Object.entries(scripts)) {
            if (s && Array.isArray(s.steps)) {
                botInstance._scripts[name] = { ...s, name };
            }
        }
        refreshTriggerIndex();
    };
    botInstance.preloadScripts = preloadScriptsFn;

    botInstance.tryStartScript = tryStartScript;
    botInstance.startScript = (name) => { tryStartScript(name); };

    botInstance.stopScript = () => {
        if (!current()) return;
        cancelPreemption();
        if (currentRun?.isCurrent()) {
            const { name } = currentRun;
            currentRun.aborted = true;
            emitLog(`手动停止脚本: ${name}`);
        }
        // 清除断线自动恢复标记，避免下次重连又把它拉起来
        if (!currentRun?.temporary && botInstance.config.settings?.activeScript) {
            botInstance.config.settings.activeScript = null;
            if (typeof botInstance.saveConfig === 'function') botInstance.saveConfig();
        }
    };

    const deleteScriptFn = (name) => {
        if (!current()) return { success: false, error: '机器人已离线' };
        if (pendingUrgent?.name === name) cancelPreemption();
        if (botInstance._runningScript?.name === name) {
            botInstance.stopScript();
        }
        delete botInstance._scripts[name];
        refreshTriggerIndex();
        emitLog(`脚本已删除: ${name}`);
        return { success: true };
    };
    botInstance.deleteScript = deleteScriptFn;

    botInstance.listScripts = () => {
        return Object.entries(botInstance._scripts).map(([name, script]) => ({
            name,
            enabled: script.enabled !== false,
            description: script.description,
            trigger: script.trigger || { type: 'manual' },
            loop: !!script.loop,
            loopDelay: script.loopDelay,
            server: script.server,
            category: script.category,
            stepCount: (script.steps || []).length,
            running: botInstance._runningScript?.name === name
        }));
    };

    botInstance.getScriptDetail = (name) => botInstance._scripts[name] || null;

    botInstance.getScriptVars = () => ({ ...botInstance._scriptVars });

    botInstance.getScriptRuntimeSnapshot = () => ({
        ...botInstance._scriptRuntime,
        trace: Array.isArray(botInstance._scriptRuntime?.trace) ? botInstance._scriptRuntime.trace.slice() : [],
        vars: { ...botInstance._scriptVars },
    });

    // 运行一段临时步骤（地点「到达脚本」/ 编辑器草稿试跑共用）。
    // 与命名脚本共用单运行槽：已有脚本在跑时拒绝，避免并发抢操作。
    botInstance.runSteps = (steps, label, opts = {}) => {
        if (!Array.isArray(steps) || steps.length === 0) return { success: false, error: '没有可执行的步骤' };
        const name = label || (opts.draft ? '试跑草稿' : '临时步骤');
        return startRun(name, {
            inline: { steps, loop: opts.loop, loopDelay: opts.loopDelay },
            draft: !!opts.draft,
        });
    };

    // ==================== 启动 ====================
    // 按需启动触发器定时器：无自动触发脚本时不挂 2s interval
    refreshTriggerIndex();

    botInstance.cleanupHooks = botInstance.cleanupHooks || [];
    const cleanup = () => {
        if (disposed) return;
        cancelPreemption();
        if (currentRun) currentRun.aborted = true;
        disposed = true;
        scriptCleanups.delete(botInstance);
        if (currentRun && botInstance._runningScript === currentRun) {
            botInstance._runningScript = null;
            botInstance._scriptRuntime.status = 'stopped';
            botInstance._scriptRuntime.finishedAt = Date.now();
        }
        clearTriggerTimer();
        clearTimeout(varsTimer);
        if (botInstance._varsEmitTimer === varsTimer) botInstance._varsEmitTimer = null;
        if (botInstance.saveScript === saveScriptFn) botInstance.saveScript = undefined;
        if (botInstance.preloadScripts === preloadScriptsFn) botInstance.preloadScripts = undefined;
        if (botInstance.deleteScript === deleteScriptFn) botInstance.deleteScript = undefined;
        bot.removeListener('message', onChatForTrigger);
        bot.removeListener('respawn', onRespawnForTrigger);
        bot.removeListener('health', onHealthForTrigger);
        bot.removeListener('end', cleanup);
    };
    scriptCleanups.set(botInstance, cleanup);
    bot.once('end', cleanup);
    botInstance.cleanupHooks.push(cleanup);
};
