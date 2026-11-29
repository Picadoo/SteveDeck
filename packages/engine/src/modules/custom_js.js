// 原生 JS 自定义脚本运行时：高级用户用文档化的 bot API 写真正的 JS，运行时加载执行。
// 仅在 ENGINE_ALLOW_JS !== '0' 时开放（见 moduleHandlers 网关）。

const { goals, Movements } = require("mineflayer-pathfinder");
const vec3 = require("vec3");

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

module.exports = (botInstance) => {
  const bot = botInstance.bot;

  const emitLog = (msg) => botInstance.uiLog(`[JS] ${msg}`);

  let state = null; // { name, cancelled, _timers, _listeners }

  // 统一解绑某次运行经 api 注册的监听/定时器(MODB-1)。直接用 bot.on / 全局 setInterval 的不在此列（文档已说明）。
  function disposeRun(st) {
    if (!st) return;
    for (const t of st._timers || []) {
      try { clearInterval(t); clearTimeout(t); } catch (_e) { /* ignore */ }
    }
    for (const pair of st._listeners || []) {
      try { bot.removeListener(pair[0], pair[1]); } catch (_e) { /* ignore */ }
    }
    st._timers = [];
    st._listeners = [];
  }

  function buildApi(st) {
    return {
      bot,
      mineflayer: require("mineflayer"),
      Vec3: vec3.Vec3 || vec3,
      goals,
      log: (...a) =>
        emitLog(a.map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x))).join(" ")),
      chat: (msg) => bot.chat(String(msg)),
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, Math.min(Number(ms) || 0, 600000)))),
      get stopped() {
        return st.cancelled;
      },
      pos: () => (bot.entity ? bot.entity.position.clone() : null),
      health: () => ({ health: bot.health, food: bot.food }),
      observe: () => require("../ai/observe").buildObservation(botInstance.config.id),
      // 可选第 5 参 timeoutMs（默认 60s，上限 10min）：目标不可达时 goal_reached 永不触发，
      // 没有超时 await api.goto() 会永久挂起、监听器泄漏（MODB-1 修复：监听/定时器都登记进本次运行，停脚本必回收）
      goto: (x, y, z, range = 1, timeoutMs = 60000) =>
        new Promise((resolve) => {
          try {
            // 复用实例的「无破坏模式」策略（受保护地图不挖不搭）；老实例回退默认
            const mv =
              typeof botInstance.makeMovements === "function"
                ? botInstance.makeMovements()
                : new Movements(bot, botInstance.getMcData());
            bot.pathfinder.setMovements(mv);
            bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, range));
            let timer = null;
            const done = (ok) => {
              if (timer) { clearTimeout(timer); timer = null; }
              bot.removeListener("goal_reached", onReached);
              resolve(ok);
            };
            const onReached = () => done(true);
            bot.once("goal_reached", onReached);
            st._listeners.push(["goal_reached", onReached]); // 登记：脚本停止时 disposeRun 能解绑
            timer = setTimeout(() => {
              try { bot.pathfinder.setGoal(null); } catch (_e) { /* ignore */ }
              done(false); // 超时视为走不到：停掉寻路目标，别让 bot 无限撞墙
            }, Math.max(1000, Math.min(Number(timeoutMs) || 60000, 600000)));
            st._timers.push(timer);
          } catch (_e) {
            resolve(false);
          }
        }),
      stopGoto: () => {
        try {
          bot.pathfinder.setGoal(null);
        } catch {
          /* ignore */
        }
      },
      // 容器 / GUI
      openContainer: (x, y, z) => botInstance.openContainerAt(x, y, z),
      clickSlot: (slot, button = 0, mode = 0) => botInstance.clickWindowSlot(slot, button, mode),
      closeWindow: () => botInstance.closeGui(),
      window: () => botInstance.getWindow(),
      // 受控注册(MODB-1)：经 api 注册的监听/定时器会在脚本停止时被统一解绑；
      // 直接用 bot.on(...) / 全局 setInterval 不会被自动清理（请优先用这些包装版）。
      on: (event, handler) => {
        bot.on(event, handler);
        st._listeners.push([event, handler]);
        return () => bot.removeListener(event, handler);
      },
      once: (event, handler) => {
        bot.once(event, handler);
        st._listeners.push([event, handler]);
      },
      off: (event, handler) => bot.removeListener(event, handler),
      setInterval: (cb, ms) => {
        const t = setInterval(cb, Math.max(10, Number(ms) || 0));
        st._timers.push(t);
        return t;
      },
      setTimeout: (cb, ms) => {
        const t = setTimeout(cb, Math.max(0, Number(ms) || 0));
        st._timers.push(t);
        return t;
      },
      clearInterval: (t) => clearInterval(t),
      clearTimeout: (t) => clearTimeout(t),
    };
  }

  /** 运行一段自定义 JS。code 体内可 await，可用 api/bot/log/sleep/chat/Vec3/require。 */
  botInstance.runCustomJs = (name, code) => {
    // MODB-2：执行入口再复检开关（防 js:run 网关之外的内部调用者绕过 RCE 风险面）
    if (process.env.ENGINE_ALLOW_JS !== "1") {
      emitLog("已禁用自定义 JS（需引擎 .env 设 ENGINE_ALLOW_JS=1）");
      return { ok: false, error: "自定义 JS 已禁用" };
    }
    botInstance.stopCustomJs();
    const st = { name: name || "未命名脚本", cancelled: false, _timers: [], _listeners: [] };
    state = st;
    botInstance._customJs = st;
    emitLog(`运行「${st.name}」`);

    let fn;
    try {
      fn = new AsyncFunction("api", "bot", "log", "sleep", "chat", "Vec3", "require", code);
    } catch (e) {
      emitLog(`语法错误: ${e.message}`);
      state = null;
      botInstance._customJs = null;
      return { ok: false, error: e.message };
    }

    const api = buildApi(st);
    Promise.resolve()
      .then(() => fn(api, bot, api.log, api.sleep, api.chat, api.Vec3, require))
      .then(() => {
        if (!st.cancelled) emitLog(`「${st.name}」结束`);
      })
      .catch((e) => emitLog(`错误: ${e?.message ? e.message : e}`))
      .finally(() => {
        if (state === st) {
          state = null;
          botInstance._customJs = null;
        }
      });
    return { ok: true };
  };

  botInstance.stopCustomJs = () => {
    if (!state) return false;
    state.cancelled = true;
    emitLog(`停止「${state.name}」`);
    disposeRun(state); // MODB-1：解绑脚本经 api 注册的监听/定时器
    try {
      if (botInstance.clearPathfinderGoal) botInstance.clearPathfinderGoal();
      else bot.pathfinder?.setGoal(null);
    } catch {
      /* ignore */
    }
    state = null;
    botInstance._customJs = null;
    return true;
  };

  // 断线时取消运行
  botInstance.cleanupHooks = botInstance.cleanupHooks || [];
  botInstance.cleanupHooks.push(() => {
    if (state) { state.cancelled = true; disposeRun(state); }
    state = null;
    botInstance._customJs = null;
  });
};
