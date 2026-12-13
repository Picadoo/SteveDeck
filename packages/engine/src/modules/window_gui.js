// 窗口/GUI 交互：把服务器打开的容器/菜单 GUI 暴露给前端，并支持点击槽位操作。
// 适配大量 RPG 服的「箱子菜单」(DeluxeMenus 等) 与普通箱子。

const vec3 = require("vec3");
const { ServerEvents } = require("@mcbot/protocol"); // DESK-6：用协议常量 emit，避免与 TS 端事件名漂移
const { enchantNames, parseChat, flattenChat, customName, iconId } = require("../utils/items");
const { findMatchingSlot } = require("../utils/guiMatch");
const path = require("path");
const windowCleanups = new WeakMap();

function mkVec(x, y, z) {
  try {
    if (vec3?.Vec3) return new vec3.Vec3(x, y, z);
  } catch {
    /* ignore */
  }
  return vec3(x, y, z);
}

function txt(v) {
  if (v == null) return null;
  let s;
  if (typeof v === "string") s = v;
  else {
    try {
      s = v.toString();
    } catch {
      s = null;
    }
  }
  if (!s || s === "[object Object]") {
    try {
      s = flattenChat(v);
    } catch {
      return null;
    }
  }
  s = String(parseChat(s)).replace(/§./gi, "").trim();
  return s || null;
}

// 单个物品 → 前端槽位结构。slot=-1 用于光标物品（不属于任何格）。
function serItem(it, i) {
  if (!it) return null;
  // 深度解析 NBT：RPG 服菜单物品名/Lore 常带 §颜色码，保留原文供前端彩色渲染（McText）。
  let rawName = it.displayName;
  let loreLines = [];
  if (it.nbt?.value?.display) {
    const d = it.nbt.value.display.value;
    if (d.Name) rawName = d.Name.value;
    if (d.Lore?.value?.value) loreLines = d.Lore.value.value;
  }
  rawName = String(parseChat(rawName));
  return {
    slot: i,
    name: rawName.replace(/§./gi, ""), // 纯文本（搜索/标题回退）
    display: rawName, // 原始（含 §颜色码）
    id: iconId(it), // 物品 id（贴图来源；染料按 metadata 分色）
    count: it.count,
    lore: loreLines.map((l) => String(parseChat(l))).join("\n"), // 保留颜色码
    enchants: enchantNames(it),
  };
}

function serialize(win, automatedBy = null) {
  if (!win) return null;
  const raw = win.slots || [];
  const slots = raw.map((it, i) => serItem(it, i));
  return {
    id: typeof win.id === "number" ? win.id : 0,
    type: String(win.type ?? ""),
    title: txt(win.title) || "容器",
    slotCount: slots.length,
    // 容器部分的槽位数：之后是玩家自己的背包
    inventoryStart: typeof win.inventoryStart === "number" ? win.inventoryStart : null,
    slots,
    // 光标上正拿着的物品（拿起/拖动中）。prismarine-windows 的 selectedItem 即「鼠标手中物」，空手为 null。
    cursor: serItem(win.selectedItem, -1),
    automated: !!automatedBy,
    automatedBy: automatedBy || null,
  };
}

module.exports = (botInstance) => {
  windowCleanups.get(botInstance)?.();
  const bot = botInstance.bot;
  const epoch = botInstance._epoch;
  const connection = botInstance._connEpoch;
  const windowWorlds = new WeakMap();
  const closed = Symbol("closed");
  const operations = new Set();
  let disposed = false;
  const current = () => !disposed && botInstance.bot === bot && botInstance._epoch === epoch
    && botInstance._connEpoch === connection && !bot._client.ended && !botInstance.destroyed
    && !botInstance.isExplicitlyQuitting && botInstance._hasSpawned !== false;
  const liveWindow = (win) => !!win && current() && win === bot.currentWindow
    && (!windowWorlds.has(win) || windowWorlds.get(win) === botInstance._worldEpoch);
  if (bot.currentWindow) windowWorlds.set(bot.currentWindow, botInstance._worldEpoch);

  function beginOperation(timeout, timeoutMessage, valid = () => true) {
    const world = botInstance._worldEpoch;
    let failure;
    let interrupt;
    const interrupted = new Promise((resolve) => { interrupt = resolve; });
    const active = () => !failure && current() && world === botInstance._worldEpoch && valid();
    const cancel = (message = "窗口已切换或连接已失效") => {
      failure ??= Object.assign(new Error(message), { retryable: false });
      interrupt();
    };
    const check = () => {
      if (!active()) cancel();
      if (failure) throw failure;
    };
    const wait = async (promise) => {
      const result = await Promise.race([promise, interrupted]);
      check();
      return result;
    };
    const delay = async (ms, until) => {
      let timer;
      const pause = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
      try {
        await wait(until ? Promise.race([until, pause]) : pause);
      } finally {
        clearTimeout(timer);
      }
    };
    const timer = timeout ? setTimeout(() => cancel(timeoutMessage), timeout) : null;
    const watchdog = setInterval(() => { if (!active()) cancel(); }, 100);
    operations.add(cancel);
    const finish = () => {
      clearTimeout(timer);
      clearInterval(watchdog);
      operations.delete(cancel);
    };
    return { active, cancel, check, wait, delay, finish };
  }

  const emit = (event, data) =>
    botInstance.io
      .to(botInstance._room)
      .to("admin")
      .emit(event, { user: bot.username, ownerId: botInstance.config.ownerId, ...data });

  const localAutoStack = [];
  const resolveAutoSource = () => {
    if (localAutoStack.length > 0) return localAutoStack[localAutoStack.length - 1];
    if (typeof botInstance.getAutoGuiSource === "function") {
      return botInstance.getAutoGuiSource();
    }
    if (botInstance._runningScript?.name) return `脚本：${botInstance._runningScript.name}`;
    if (botInstance._customJs?.name) return `JS：${botInstance._customJs.name}`;
    if (botInstance._fishValuationProcess) return "库存估值";
    return null;
  };
  let boundWin = null;
  let activeWinAutomatedBy = null;
  const serializeCurrent = (win) => {
    if (!win) return null;
    // P2-28：窗口开启瞬间已锁定其归属来源；同一窗口刷新槽位时沿用打开时归属，不被后续启动的脚本覆盖
    const src = win === boundWin ? activeWinAutomatedBy : resolveAutoSource();
    return serialize(win, src);
  };

  // 当前窗口快照
  botInstance.getWindow = () => liveWindow(bot.currentWindow) ? serializeCurrent(bot.currentWindow) : null;
  let Item;
  const decodeItem = (item) => {
    if (!Item) {
      const mfDir = path.dirname(require.resolve("mineflayer"));
      Item = require(require.resolve("prismarine-item", { paths: [mfDir] }))(bot.registry);
    }
    return Item.fromNotch(item);
  };

  // 点击槽位（button: 0 左键 / 1 右键；mode: 0 普通点击）
  let pendingClick = null;
  async function clickWindowSlot(slot, button = 0, mode = 0, expectedWindowId, followMenu = false) {
    const win = bot.currentWindow;
    if (!win) throw new Error("当前没有打开的窗口");
    const windowId = win.id;
    if (!liveWindow(win) || (expectedWindowId !== undefined && expectedWindowId !== windowId)) {
      throw new Error("窗口已切换，请在刷新后的界面重新选择槽位");
    }
    if (!Array.isArray(win.slots) || !Number.isInteger(slot) || slot < 0 || slot >= win.slots.length
      || ![0, 1].includes(button) || ![0, 1].includes(mode)) throw new Error("无效的槽位或点击方式");
    if (pendingClick?.active()) throw new Error("上一笔窗口操作尚未完成，请稍后再点");
    pendingClick?.cancel();
    const sameWindow = () => liveWindow(win) && win.id === windowId;
    const operation = beginOperation(6500, "窗口点击超时，请核对物品位置（未自动重试）",
      () => sameWindow() || followMenu);
    pendingClick = operation;
    let onItems;
    let receivedResync = false;
    const serverSlots = new Map();
    let serverCursor;
    const onSlot = (packet) => {
      if (!operation.active() || !sameWindow()) return;
      if (packet.windowId === windowId && packet.slot >= 0 && packet.slot < win.slots.length) {
        serverSlots.set(packet.slot, packet.item);
      } else if (packet.windowId === -1 && packet.slot === -1) serverCursor = packet.item;
    };
    bot._client.on("set_slot", onSlot);
    const reconcile = () => {
      if (!operation.active() || !sameWindow()) return;
      // 有些插件先更新物品再发 transaction；Mineflayer 的 acceptClick 随后会覆盖它。
      // 用本次点击期间真正收到的服务器数据覆盖预测，不推算未知模组物品的堆叠上限。
      for (const [index, item] of serverSlots) win.updateSlot(index, decodeItem(item));
      if (serverCursor !== undefined) {
        win.selectedItem = decodeItem(serverCursor);
        bot.inventory.selectedItem = win.selectedItem;
      }
    };
    const resynced = new Promise((resolve) => {
      onItems = (packet) => {
        if (!operation.active() || !sameWindow() || packet.windowId !== windowId) return;
        if (Array.isArray(packet.items)) {
          packet.items.forEach((item, index) => { if (index < win.slots.length) serverSlots.set(index, item); });
        }
        receivedResync = true;
        resolve();
      };
      bot._client.on("window_items", onItems);
    });
    try {
      await operation.wait(bot.clickWindow(slot, button, mode));
      await operation.delay(150);
      operation.check();
      reconcile();
      return sameWindow() ? serializeCurrent(win) : null;
    } catch (err) {
      operation.check();
      if (!sameWindow() || !/Server rejected transaction|didn't respond to transaction/i.test(err?.message || "")) throw err;
      // Mineflayer 已确认拒绝包；等服务器重发窗口内容再推送，绝不重发可能涉及交易的点击。
      await operation.delay(800, resynced);
      if (!sameWindow()) throw err;
      reconcile();
      if (sameWindow()) emit(ServerEvents.WINDOW_UPDATE, { window: serializeCurrent(win) });
      const detail = receivedResync ? "已按服务器数据刷新窗口" : "尚未收到该窗口的完整重同步，请关闭后重新打开";
      throw new Error(`服务器未确认槽位 ${slot} 的物品操作，${detail}；请核对物品位置（未自动重试）`);
    } finally {
      operation.finish();
      bot._client.removeListener("window_items", onItems);
      bot._client.removeListener("set_slot", onSlot);
      if (pendingClick === operation) pendingClick = null;
    }
  }
  botInstance.clickWindowSlot = clickWindowSlot;

  // 1.12 的光标同步使用 windowId=-1/slot=-1，Mineflayer 的普通 set_slot 分支会忽略它。
  // 拒绝交易后的服务器重同步必须覆盖 selectedItem，否则下一次放下会用旧的光标堆栈预测。
  const onCursorSlot = (packet) => {
    if (!current() || (bot.currentWindow && !liveWindow(bot.currentWindow))) return;
    if (packet.windowId !== -1 || packet.slot !== -1) return;
    try {
      const selected = decodeItem(packet.item);
      bot.inventory.selectedItem = selected;
      if (bot.currentWindow) bot.currentWindow.selectedItem = selected;
      scheduleUpdate();
    } catch {
      /* 畸形 NBT 忽略，避免抛崩 client 事件流 */
    }
  };
  bot._client.on("set_slot", onCursorSlot);

  // 关闭当前窗口（传 expectedWindowId 时校验窗口 ID，防止误关脚本后续打开的新窗口）
  botInstance.closeGui = (expectedWindowId) => {
    if (liveWindow(bot.currentWindow)) {
      if (
        expectedWindowId !== undefined &&
        bot.currentWindow.id !== Number(expectedWindowId)
      ) {
        return false;
      }
      try {
        bot.closeWindow(bot.currentWindow);
      } catch {
        return false;
      }
      return true;
    }
    return false;
  };

  botInstance.exploreMenuItem = async (keyword, opts = {}) => {
    if (!current()) throw new Error("连接已失效");
    const run = async () => {
      const timeout = Number(opts.timeout) || 8000;
      const kw = String(keyword || "").toLowerCase();
      if (!kw) throw new Error("请提供物品名关键词");
      const item = bot.inventory.items().find(
        (i) => i.name.toLowerCase().includes(kw) || customName(i).toLowerCase().includes(kw),
      );
      if (!item) throw new Error(`背包里没有名字含「${keyword}」的物品`);
      const operation = beginOperation();
      const initialWindow = bot.currentWindow;
      let onOpen;
      let openTimer;
      try {
        await operation.wait(bot.equip(item, "hand"));
        if (bot.currentWindow !== initialWindow) throw new Error("装备物品期间窗口已切换");
        const opened = new Promise((resolve) => {
          onOpen = resolve;
          bot.once("windowOpen", onOpen);
          openTimer = setTimeout(() => operation.cancel("使用后未弹出界面（可能不是菜单物品，或服务器有延迟）"), timeout);
        });
        if (opts.keep) botInstance.markManualGuiIntent?.(timeout);
        let [win] = await operation.wait(Promise.all([opened, bot.activateItem()]));
        clearTimeout(openTimer);
        const checkWindow = () => {
          operation.check();
          if (!liveWindow(win)) throw new Error("菜单窗口已切换或关闭");
        };
        const waitSlots = async () => {
          const deadline = Date.now() + 1500;
          checkWindow();
          while (Date.now() < deadline && !win.slots.some(Boolean)) {
            await operation.delay(100);
            checkWindow();
          }
        };
        await waitSlots();
        const trail = [];
        for (const pathKw of Array.isArray(opts.clickPath) ? opts.clickPath : []) {
          checkWindow();
          const slot = findMatchingSlot(win.slots, String(pathKw), { matchLore: true });
          if (slot < 0) {
            trail.push({ keyword: pathKw, found: false });
            break;
          }
          trail.push({ keyword: pathKw, slot });
          const onNext = (next) => { win = next; };
          bot.once("windowOpen", onNext);
          try {
            if (opts.keep) botInstance.markManualGuiIntent?.();
            await operation.wait(botInstance.clickWindowSlot(slot, 0, 0, win.id, true));
            await operation.delay(500);
          } finally {
            bot.removeListener("windowOpen", onNext);
          }
          await waitSlots();
        }
        checkWindow();
        const snapshot = serializeCurrent(win);
        if (!opts.keep) botInstance.closeGui(win.id);
        return { usedItem: customName(item) || item.name, trail, window: snapshot };
      } finally {
        clearTimeout(openTimer);
        if (onOpen) bot.removeListener("windowOpen", onOpen);
        operation.finish();
      }
    };
    if (!opts.keep) {
      if (typeof botInstance.withAutoGui === "function") {
        return botInstance.withAutoGui("菜单探查", run);
      }
      localAutoStack.push("菜单探查");
      try {
        return await run();
      } finally {
        localAutoStack.pop();
      }
    }
    return run();
  };

  botInstance.listMenuCandidates = () => {
    try {
      return bot.inventory
        .items()
        .map((i) => ({ slot: i.slot, id: i.name, name: customName(i) || i.displayName || i.name, count: i.count }))
        .filter((x) => x.name && x.name !== x.id);
    } catch {
      return [];
    }
  };

  // 扫描附近容器（箱子/木桶/潜影盒等），返回坐标+距离，省去手填 XYZ
  botInstance.scanContainers = () => {
    if (!bot.entity) return [];
    const mcData = botInstance.getMcData();
    const names = [
      "chest", "trapped_chest", "ender_chest", "barrel", "hopper", "dispenser", "dropper",
      "shulker_box", "white_shulker_box", "orange_shulker_box", "magenta_shulker_box",
      "light_blue_shulker_box", "yellow_shulker_box", "lime_shulker_box", "pink_shulker_box",
      "gray_shulker_box", "light_gray_shulker_box", "cyan_shulker_box", "purple_shulker_box",
      "blue_shulker_box", "brown_shulker_box", "green_shulker_box", "red_shulker_box", "black_shulker_box",
    ];
    const ids = names.map((n) => mcData.blocksByName[n]?.id).filter((x) => x != null);
    let positions = [];
    try {
      positions = bot.findBlocks({ matching: ids, maxDistance: 32, count: 40 });
    } catch {
      /* ignore */
    }
    return positions
      .map((p) => {
        const block = bot.blockAt(p);
        return {
          x: p.x, y: p.y, z: p.z,
          name: (block?.name) || "container",
          distance: Math.round(bot.entity.position.distanceTo(p) * 10) / 10,
        };
      })
      .sort((a, b) => a.distance - b.distance);
  };

  // 打开坐标处容器：先寻路靠近再开
  botInstance.openContainerAt = async (x, y, z, opts = {}) => {
    if (!current()) throw new Error("连接已失效");
    const world = botInstance._worldEpoch;
    const initialWindow = bot.currentWindow;
    const block = bot.blockAt(mkVec(x, y, z));
    if (!block) throw new Error("该位置没有方块");
    try {
      const { goals } = require("mineflayer-pathfinder");
      if (bot.entity.position.distanceTo(block.position) > 3) {
        // 带超时：不可达坐标的裸 goto 可能永不返回 → openContainerAt 永久挂死（前端只看到 8s 请求超时）
        const gotoWithTimeout = require("../utils/gotoWithTimeout");
        await gotoWithTimeout(bot, new goals.GoalNear(x, y, z, 2), 15000, { botInstance });
      }
    } catch {
      /* 靠不近也尝试直接开 */
    }
    if (!current() || world !== botInstance._worldEpoch || initialWindow !== bot.currentWindow) {
      throw new Error("寻路期间窗口或世界已切换");
    }
    const operation = beginOperation(12000, "打开容器超时（12 秒），可能距离过远或该方块不可交互");
    try {
      if (opts?.manual) botInstance.markManualGuiIntent?.(12000);
      const win = await operation.wait(bot.openContainer(block));
      if (!liveWindow(win)) throw new Error("容器窗口已切换或关闭");
      return serializeCurrent(win);
    } finally {
      operation.finish();
    }
  };

  // —— 自动刷新 —— 服务端原地更新槽位（菜单翻页/按钮切换，不重开窗口）时，前端跟着刷新。
  let updateTimer = null;
  let closeTimer = null;

  const pushUpdate = (win, world) => {
    updateTimer = null;
    // 动画菜单（DeluxeMenus 闪烁图标等）会让 updateSlot 每 120ms 触发全量序列化+广播，
    // 脚本停在打开的菜单上时可持续数分钟。无人观看直接跳过（WINDOW_OPEN/CLOSE 照发，
    // 前端本就只在「GUI 面板打开着」时消费 update；新看客重开窗口走 ack 拉取）。
    if (!liveWindow(win) || botInstance._worldEpoch !== world || !botInstance.hasWatchers()) return;
    emit(ServerEvents.WINDOW_UPDATE, { window: serializeCurrent(win) });
  };
  const scheduleUpdate = () => {
    if (updateTimer || !liveWindow(bot.currentWindow)) return;
    updateTimer = setTimeout(pushUpdate, 120, bot.currentWindow, botInstance._worldEpoch);
  };
  const bindWindow = (win) => {
    if (boundWin === win) return;
    if (boundWin) boundWin.removeListener("updateSlot", scheduleUpdate);
    boundWin = win || null;
    if (boundWin) boundWin.on("updateSlot", scheduleUpdate);
  };

  const onOpen = (win) => {
    if (!current() || !win || bot.currentWindow !== win) return;
    if (updateTimer) { clearTimeout(updateTimer); updateTimer = null; }
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } // 取消即将发出的关闭：换子菜单不闪烁
    windowWorlds.set(win, botInstance._worldEpoch);
    if (pendingClick && !pendingClick.active()) pendingClick.cancel();
    if (boundWin !== win) {
      activeWinAutomatedBy = resolveAutoSource();
      botInstance._manualGuiUntil = 0;
    }
    bindWindow(win);
    emit(ServerEvents.WINDOW_OPEN, { window: serializeCurrent(win) });
    botInstance.io.to(botInstance._room).to("admin").emit("log", {
      user: bot.username,
      ownerId: botInstance.config.ownerId,
      msg: `打开界面：${txt(win.title) || "容器"}`,
      time: new Date().toLocaleTimeString(),
    });
  };
  const onClose = (win = boundWin) => {
    if (!current() || (win && boundWin && win !== boundWin)) return;
    const world = botInstance._worldEpoch;
    if (win) windowWorlds.set(win, closed);
    if (pendingClick && !pendingClick.active()) pendingClick.cancel();
    activeWinAutomatedBy = null;
    bindWindow(null);
    if (updateTimer) { clearTimeout(updateTimer); updateTimer = null; }
    // 延迟发关闭：若紧接着触发 windowOpen（换子菜单）则被取消，避免弹窗闪一下
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (current() && world === botInstance._worldEpoch && !liveWindow(bot.currentWindow)) {
        emit(ServerEvents.WINDOW_CLOSE, {});
      }
    }, 180);
  };
  bot.on("windowOpen", onOpen);
  bot.on("windowClose", onClose);

  botInstance.cleanupHooks = botInstance.cleanupHooks || [];
  const cleanup = () => {
    if (disposed) return;
    const closingWinId = liveWindow(bot.currentWindow) ? bot.currentWindow.id : null;
    disposed = true;
    windowCleanups.delete(botInstance);
    for (const cancel of operations) cancel();
    activeWinAutomatedBy = null;
    localAutoStack.length = 0;
    bot._client.removeListener("set_slot", onCursorSlot);
    bot.removeListener("windowOpen", onOpen);
    bot.removeListener("windowClose", onClose);
    bot.removeListener("end", cleanup);
    bindWindow(null);
    if (updateTimer) { clearTimeout(updateTimer); updateTimer = null; }
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    if (closingWinId != null) {
      try {
        emit(ServerEvents.WINDOW_CLOSE, { windowId: closingWinId });
      } catch {
        /* ignore */
      }
    }
  };
  windowCleanups.set(botInstance, cleanup);
  bot.once("end", cleanup);
  botInstance.cleanupHooks.push(cleanup);
};
