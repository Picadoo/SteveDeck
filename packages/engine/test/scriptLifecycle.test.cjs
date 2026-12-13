const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: flush } = require('node:timers/promises');
const install = require('../src/modules/script_engine');
const { ServerEvents } = require('@mcbot/protocol');

function fixture(context) {
    const events = [];
    const logs = [];
    const io = {
        to() { return io; },
        emit(event, data) { events.push({ event, ...data }); },
    };
    const inst = {
        _epoch: 0, _worldEpoch: 0, config: { settings: {} }, io,
        cleanupHooks: [], timers: [], uiLog: (message) => logs.push(message),
    };
    function mount() {
        inst._epoch++;
        inst.bot = Object.assign(new EventEmitter(), {
            username: 'test', entity: {}, health: 20, food: 10, _client: new EventEmitter(),
        });
        install(inst);
        return inst.cleanupHooks.at(-1);
    }
    const cleanup = mount();
    context.after(() => {
        for (const dispose of inst.cleanupHooks) dispose();
    });
    return { inst, bot: inst.bot, logs, events, mount, cleanup };
}

function clock(context) {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    return async (ms) => {
        context.mock.timers.tick(ms);
        await flush();
    };
}

test('tryStartScript 同步校验，失败不改续跑标记，旧入口仍返回 void', async (context) => {
    const { inst, bot, cleanup } = fixture(context);
    const saves = [];
    inst.saveConfig = () => saves.push(inst.config.settings.activeScript);
    inst.preloadScripts({ loop: { loop: true, steps: [{ do: 'wait_spawn' }] } });
    bot.entity = null;
    assert.match(inst.tryStartScript('loop').error, /在线/);
    assert.equal(inst.runSteps([{ do: 'log' }]).success, false);
    bot.entity = {};
    for (const name of ['missing', 'constructor', '__proto__']) {
        assert.match(inst.tryStartScript(name).error, /不存在/);
    }
    assert.equal(inst._runningScript, null);
    assert.deepEqual(inst.tryStartScript('loop'), { success: true });
    assert.equal(inst._runningScript.name, 'loop');
    assert.match(inst.tryStartScript('loop').error, /运行/);
    assert.equal(inst.runSteps([{ do: 'log' }]).success, false);
    assert.deepEqual(saves, ['loop']);
    inst.stopScript();
    assert.equal(bot.listenerCount('spawn'), 0);
    await flush();
    assert.equal(inst._runningScript, null);
    assert.deepEqual(saves, ['loop', null]);
    assert.equal(inst.startScript('loop'), undefined);
    assert.equal(inst._runningScript.name, 'loop');
    cleanup();
    assert.equal(inst.tryStartScript('loop').success, false);
    assert.equal(inst._runningScript, null);
    assert.equal(bot.listenerCount('spawn'), 0);
});

test('临时命名脚本仍查库和占槽，启动与停止均保留已有 activeScript', async (context) => {
    const { inst } = fixture(context);
    inst.config.settings.activeScript = 'previous';
    let saves = 0;
    inst.saveConfig = () => { saves++; };
    inst.preloadScripts({ preview: { loop: true, steps: [{ do: 'wait_spawn' }] } });
    const opts = { temporary: true };
    assert.match(inst.tryStartScript('missing', opts).error, /不存在/);
    assert.deepEqual(inst.tryStartScript('preview', opts), { success: true });
    assert.equal(inst._runningScript.name, 'preview');
    assert.equal(inst.getScriptRuntimeSnapshot().draft, false);
    assert.match(inst.tryStartScript('preview', opts).error, /运行/);
    assert.equal(inst.config.settings.activeScript, 'previous');
    inst.stopScript();
    await flush();
    assert.equal(inst._runningScript, null);
    assert.equal(inst.config.settings.activeScript, 'previous');
    assert.equal(saves, 0);
    assert.deepEqual(inst.tryStartScript('preview', opts), { success: true });
    inst._worldEpoch++;
    inst.bot.emit('spawn');
    await flush();
    assert.equal(inst._runningScript, null);
    assert.equal(inst.bot.listenerCount('spawn'), 0);
    assert.equal(inst.config.settings.activeScript, 'previous');
    assert.equal(saves, 0);
});

test('wait_until 在条件为假时进入轮询，每次重新插值，普通动作仍受 cond 保护', async (context) => {
    const tick = clock(context);
    const { inst } = fixture(context);
    inst._scriptVars.threshold = 25;
    const steps = [
        { do: 'wait_until', cond: 'health >= {threshold}', condition: 'always', timeout: 10 },
        { do: 'set_var', name: 'passed', value: 1 },
        { do: 'set_var', name: 'skipped', value: 1, cond: 'dead' },
        { do: 'wait_until', condition: 'gui_open', timeout: 10 },
        { do: 'set_var', name: 'done', value: 1 },
    ];
    assert.deepEqual(inst.runSteps(steps, '条件', { draft: true }), { success: true });
    await tick(500);
    assert.equal(inst._scriptVars.passed, undefined);
    inst._scriptVars.threshold = 10;
    await tick(500);
    assert.equal(inst._scriptVars.passed, 1);
    assert.equal(inst._scriptVars.skipped, undefined);
    assert.equal(inst._scriptVars.done, undefined);
    inst.bot.currentWindow = {};
    await tick(500);
    assert.equal(inst._scriptVars.done, 1);
    assert.equal(inst._runningScript, null);
    assert.equal(steps[0].cond, 'health >= {threshold}');
});

test('if、while、break_if 支持 condition，组合条件中的 always 可用，错误条件不放行', async (context) => {
    const tick = clock(context);
    const { inst } = fixture(context);
    inst.runSteps([
        { do: 'set_var', name: 'count', value: 0 },
        { do: 'if', condition: 'dead', else: [{ do: 'set_var', name: 'alive', value: 1 }] },
        { do: 'while', condition: 'always && var count < 2', steps: [{ do: 'math_var', name: 'count', op: '+', value: 1 }] },
        { do: 'set_var', name: 'invalid', value: 1, cond: '!typo' },
        { do: 'set_var', name: 'empty', value: 1, cond: 'dead || ' },
        { do: 'break_if', condition: 'dead' },
        { do: 'set_var', name: 'reached', value: 1 },
        { do: 'break_if', condition: 'alive' },
        { do: 'set_var', name: 'never', value: 1 },
    ]);
    await flush();
    await tick(1);
    await tick(1);
    assert.deepEqual(inst.getScriptVars(), { count: 2, alive: 1, reached: 1 });
    assert.equal(inst._runningScript, null);
});

test('停止可打断子脚本重试，恢复参数且不报错、不再次执行', async (context) => {
    const tick = clock(context);
    const { inst, events } = fixture(context);
    let attempts = 0;
    inst._scriptActions.flaky = async () => { attempts++; throw new Error('failed'); };
    inst.preloadScripts({ child: { steps: [{ do: 'flaky', retry: 3, retryDelay: 60 }] } });
    inst._scriptVars.key = 'old';
    inst.runSteps([{ do: 'run_script', name: 'child', args: { key: 'temp' } }]);
    await flush();
    assert.equal(inst._scriptVars.key, 'temp');
    inst.stopScript();
    await flush();
    assert.equal(inst._runningScript, null);
    assert.equal(inst._scriptVars.key, 'old');
    await tick(61000);
    assert.equal(attempts, 1);
    assert.ok(!events.some(entry => entry.event === ServerEvents.SCRIPT_ERROR));
});

test('子脚本主动 stop 与手动停止共用一次清理，后续步骤不执行', async (context) => {
    const { inst, bot } = fixture(context);
    const cleared = [];
    inst.clearPathfinderGoal = () => cleared.push('goal');
    bot.clearControlStates = () => cleared.push('keys');
    inst.preloadScripts({ child: { steps: [{ do: 'stop' }] } });
    inst.runSteps([{ do: 'run_script', name: 'child' }, { do: 'set_var', name: 'never', value: 1 }]);
    assert.deepEqual(cleared, ['goal', 'keys']);
    inst.stopScript();
    await flush();
    assert.deepEqual(cleared, ['goal', 'keys']);
    assert.equal(inst._runningScript, null);
    assert.equal(inst._scriptVars.never, undefined);
});

test('手动接管后停止脚本，不清除人工按住的同一个键', async (context) => {
    const { inst, bot } = fixture(context);
    const calls = [];
    bot.setControlState = (key, held) => calls.push([key, held]);
    bot.clearControlStates = () => calls.push('clear');
    inst.runSteps([{ do: 'hold', key: 'forward', s: 60 }]);
    inst._manualControlActive = true;
    inst._manualControlStates = new Map([['socket', new Set(['forward'])]]);
    inst.stopScript();
    await flush();
    assert.equal(inst._runningScript, null);
    assert.deepEqual(calls, [['forward', true]]);
});

test('保命抢占打断 wait_spawn、释放寻路与按键，紧急脚本不被二次抢占', async (context) => {
    const tick = clock(context);
    const { inst, bot, events } = fixture(context);
    const cleared = [];
    inst.clearPathfinderGoal = () => cleared.push('goal');
    bot.clearControlStates = () => cleared.push('keys');
    inst.preloadScripts({
        work: { steps: [{ do: 'run_script', name: 'child' }] },
        child: { steps: [{ do: 'wait_spawn', timeout: 60 }] },
        rescue: { trigger: { type: 'health_below', value: 10 }, steps: [{ do: 'wait_chat', pattern: 'ok' }] },
        other: { trigger: { type: 'damage' }, steps: [] },
    });
    inst.startScript('work');
    assert.equal(bot.listenerCount('spawn'), 1);
    bot.health = 5;
    await tick(2000);
    assert.equal(inst._runningScript?.name, 'rescue');
    assert.equal(inst._runningScript.urgent, true);
    assert.equal(bot.listenerCount('spawn'), 0);
    assert.deepEqual(cleared, ['goal', 'keys']);
    inst._justDamaged = Date.now();
    await tick(2000);
    assert.equal(inst._runningScript?.name, 'rescue');
    inst.stopScript();
    await flush();
    assert.equal(bot.listenerCount('message'), 1);
    assert.equal(inst._runningScript, null);
    assert.ok(!events.some(entry => entry.event === ServerEvents.SCRIPT_ERROR));
});

test('手动停止取消尚未执行的抢占，未退出的动作仍占用运行槽', async (context) => {
    const tick = clock(context);
    const { inst, bot, events } = fixture(context);
    let release;
    inst._scriptActions.blocked = () => new Promise(resolve => { release = resolve; });
    inst.preloadScripts({ rescue: { trigger: { type: 'health_below' }, steps: [] } });
    inst.runSteps([{ do: 'blocked' }], '临时');
    bot.health = 2;
    await tick(2000);
    assert.equal(inst._preempting, true);
    inst.stopScript();
    assert.equal(inst.tryStartScript('rescue').success, false);
    release();
    await flush();
    assert.equal(inst._runningScript, null);
    assert.equal(inst._preempting, false);
    assert.ok(!events.some(entry => entry.name === 'rescue' && entry.status === 'running'));
});

test('旧连接的子脚本、抢占、定时器和清理钩子不写回新运行', async (context) => {
    const tick = clock(context);
    const { inst, bot, events, mount, cleanup } = fixture(context);
    let rejectOld;
    const oldStart = inst.tryStartScript;
    const oldStop = inst.stopScript;
    inst._scriptActions.blocked = () => new Promise((_, reject) => { rejectOld = reject; });
    inst.preloadScripts({
        child: { steps: [{ do: 'blocked', retry: 5 }] },
        rescue: { trigger: { type: 'health_below' }, steps: [] },
    });
    inst.runSteps([{ do: 'run_script', name: 'child', args: { key: 'old' } }], 'old');
    bot.health = 1;
    await tick(2000);
    assert.equal(inst._preempting, true);
    mount();
    assert.equal(bot.listenerCount('message'), 0);
    assert.equal(inst.timers.length, 0);
    inst.preloadScripts({ next: { trigger: { type: 'damage' }, steps: [{ do: 'wait_spawn' }] } });
    inst._scriptVars.key = 'new';
    inst.startScript('next');
    const runtime = inst.getScriptRuntimeSnapshot();
    const timer = inst._triggerTimer;
    const count = events.length;
    assert.equal(oldStart('next').success, false);
    oldStop();
    cleanup();
    rejectOld(new Error('late'));
    await flush();
    await tick(6000);
    assert.equal(inst._runningScript?.name, 'next');
    assert.equal(inst._triggerTimer, timer);
    assert.deepEqual(inst.getScriptRuntimeSnapshot(), runtime);
    assert.equal(events.length, count);
});

test('连接代次变化后旧入口失效，重新挂载会撤销原连接的等待', async (context) => {
    const { inst, bot } = fixture(context);
    inst.preloadScripts({ job: { steps: [{ do: 'wait_spawn' }] } });
    const start = inst.tryStartScript;
    start('job');
    inst._connEpoch = 2;
    assert.match(start('job').error, /在线/);
    install(inst);
    await flush();
    assert.equal(bot.listenerCount('spawn'), 0);
    assert.equal(bot.listenerCount('message'), 1);
    assert.equal(inst._runningScript, null);
});

test('聊天匹配与重挂载相邻时，旧动作不能写入新变量表', async (context) => {
    const { inst, bot, mount } = fixture(context);
    inst.runSteps([{ do: 'wait_chat', pattern: 'match', save_to: 'old' }]);
    bot.emit('message', 'match');
    await Promise.resolve();
    mount();
    await flush();
    assert.deepEqual(inst.getScriptVars(), {});
    inst.runSteps([{ do: 'wait_chat', pattern: 'reward (\\d+)', regex: true, save_to: 'result' }]);
    inst.bot.emit('message', 'reward 25');
    await flush();
    assert.deepEqual(inst.getScriptVars(), { result: 'reward 25', result_1: '25' });
});

test('世界切换不取消普通等待，断连则移除监听并结束运行', async (context) => {
    const tick = clock(context);
    const { inst, bot, logs } = fixture(context);
    inst.runSteps([{ do: 'wait_spawn' }, { do: 'wait_chat', pattern: 'ok' }]);
    inst._worldEpoch++;
    bot.emit('spawn');
    await flush();
    await tick(1000);
    assert.equal(bot.listenerCount('message'), 2);
    bot.emit('end');
    await flush();
    assert.equal(bot.listenerCount('message'), 0);
    assert.equal(inst._runningScript, null);
    assert.ok(!logs.some(message => message.includes('超时')));
});
