// 窗口/GUI 交互：把服务器打开的容器/菜单 GUI 暴露给前端，并支持点击槽位操作。
// 适配大量 RPG 服的「箱子菜单」(DeluxeMenus 等) 与普通箱子。

const vec3 = require("vec3");
const { ServerEvents } = require("@mcbot/protocol"); // DESK-6：用协议常量 emit，避免与 TS 端事件名漂移
const { enchantNames, parseChat, flattenChat, customName, iconId } = require("../utils/items");
const { findMatchingSlot } = require("../utils/guiMatch");
const path = require("path");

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
  const bot = botInstance.bot;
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
  let activeWinId = null;
  let activeWinAutomatedBy = null;
  const serializeCurrent = (win) => {
    if (!win) return null;
    // P2-28：窗口开启瞬间已锁定其归属来源；同一窗口刷新槽位时沿用打开时归属，不被后续启动的脚本覆盖
    const src = win.id === activeWinId ? activeWinAutomatedBy : resolveAutoSource();
    return serialize(win, src);
  };

  // 当前窗口快照
  botInstance.getWindow = () => serializeCurrent(bot.currentWindow);
  let Item;
  const decodeItem = (item) => {
    if (!Item) {
      const mfDir = path.dirname(require.resolve("mineflayer"));
      Item = require(require.resolve("prismarine-item", { paths: [mfDir] }))(bot.registry);
    }
    return Item.fromNotch(item);
  };

  // 点击槽位（button: 0 左键 / 1 右键；mode: 0 普通点击）
  let clickPending = false;
  botInstance.clickWindowSlot = async (slot, button = 0, mode = 0, expectedWindowId) => {
    const win = bot.currentWindow;
    if (!win) throw new Error("当前没有打开的窗口");
    if (expectedWindowId !== undefined && expectedWindowId !== win.id) {
      throw new Error("窗口已切换，请在刷新后的界面重新选择槽位");
    }
    if (!Number.isInteger(slot) || slot < 0 || slot >= win.slots.length
      || ![0, 1].includes(button) || ![0, 1].includes(mode)) throw new Error("无效的槽位或点击方式");
    if (clickPending) throw new Error("上一笔窗口操作尚未完成，请稍后再点");
    clickPending = true;
    let resyncTimer;
    let onItems;
    let receivedResync = false;
    const serverSlots = new Map();
    let serverCursor;
    const onSlot = (packet) => {
      if (packet.windowId === win.id && packet.slot >= 0 && packet.slot < win.slots.length) {
        serverSlots.set(packet.slot, packet.item);
      } else if (packet.windowId === -1 && packet.slot === -1) serverCursor = packet.item;
    };
    bot._client.on("set_slot", onSlot);
    const reconcile = () => {
      if (bot.currentWindow !== win) return;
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
        if (packet.windowId !== win.id) return;
        if (Array.isArray(packet.items)) {
          packet.items.forEach((item, index) => { if (index < win.slots.length) serverSlots.set(index, item); });
        }
        receivedResync = true;
        resolve();
      };
      bot._client.on("window_items", onItems);
    });
    try {
      await bot.clickWindow(slot, button, mode);
      await new Promise((r) => setTimeout(r, 150));
      reconcile();
      return serializeCurrent(bot.currentWindow);
    } catch (err) {
      if (!/Server rejected transaction/.test(err?.message || "")) throw err;
      // Mineflayer 已确认拒绝包；等服务器重发窗口内容再推送，绝不重发可能涉及交易的点击。
      await Promise.race([resynced, new Promise((resolve) => { resyncTimer = setTimeout(resolve, 800); })]);
      reconcile();
      if (bot.currentWindow) emit(ServerEvents.WINDOW_UPDATE, { window: serializeCurrent(bot.currentWindow) });
      else emit(ServerEvents.WINDOW_CLOSE, {});
      const detail = receivedResync ? "已按服务器数据刷新窗口" : "尚未收到该窗口的完整重同步，请关闭后重新打开";
      throw new Error(`服务器未确认槽位 ${slot} 的物品操作，${detail}；请核对物品位置（未自动重试）`);
    } finally {
      clearTimeout(resyncTimer);
      bot._client.removeListener("window_items", onItems);
      bot._client.removeListener("set_slot", onSlot);
      clickPending = false;
    }
  };

  // 1.12 的光标同步使用 windowId=-1/slot=-1，Mineflayer 的普通 set_slot 分支会忽略它。
  // 拒绝交易后的服务器重同步必须覆盖 selectedItem，否则下一次放下会用旧的光标堆栈预测。
  const onCursorSlot = (packet) => {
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
    if (bot.currentWindow) {
      if (
        expectedWindowId !== undefined &&
        Number.isFinite(Number(expectedWindowId)) &&
        bot.currentWindow.id !== Number(expectedWindowId)
      ) {
        return false;
      }
      try {
        bot.closeWindow(bot.currentWindow);
      } catch {
        /* ignore */
      }
      return true;
    }
    return false;
  };

  // 【AI 主动探索】用背包里某个名字的物品打开 GUI，抓取完整内容后关闭，返回结构。
  // 让 AI/用户无需逐个手点就能搞清服务器定制菜单里有什么（物品名/lore/槽位）——主动探查而非被动观察。
  botInstance.exploreMenuItem = async (keyword, opts = {}) => {
    const run = async () => {
      const timeout = Number(opts.timeout) || 8000;
      const kw = String(keyword || "").toLowerCase();
      if (!kw) throw new Error("请提供物品名关键词");
      const item = bot.inventory.items().find(
        (i) => i.name.toLowerCase().includes(kw) || customName(i).toLowerCase().includes(kw),
      );
      if (!item) throw new Error(`背包里没有名字含「${keyword}」的物品`);
      await bot.equip(item, "hand");
      // 先挂监听再使用，等服务器弹出的新窗口
      const winP = new Promise((resolve, reject) => {
        const onOpen = (win) => {
          clearTimeout(t);
          resolve(win);
        };
        const t = setTimeout(() => {
          bot.removeListener("windowOpen", onOpen);
          reject(new Error("使用后未弹出界面（可能不是菜单物品，或服务器有延迟）"));
        }, timeout);
        bot.once("windowOpen", onOpen);
      });
      bot.activateItem();
      let win = await winP;
      // open_window 后服务器再发 window_items 填充槽位，等到有内容再快照（最多 1.5s）
      const waitSlots = async (w) => {
        const dl = Date.now() + 1500;
        while (Date.now() < dl && !(w.slots || []).some((s) => s)) await new Promise((r) => setTimeout(r, 100));
      };
      await waitSlots(win);
      // 主动深入：clickPath 逐级点进子菜单（按 名字/lore 关键词找槽位点击），抓最末一级结构
      const trail = [];
      for (const pathKw of Array.isArray(opts.clickPath) ? opts.clickPath : []) {
        if (!bot.currentWindow) break;
        const slot = findMatchingSlot(bot.currentWindow.slots, String(pathKw), { matchLore: true });
        if (slot < 0) {
          trail.push({ keyword: pathKw, found: false });
          break;
        }
        trail.push({ keyword: pathKw, slot });
        await bot.clickWindow(slot, 0, 0);
        await new Promise((r) => setTimeout(r, 500));
        if (bot.currentWindow) await waitSlots(bot.currentWindow);
      }
      win = bot.currentWindow || win;
      const snapshot = serializeCurrent(win);
      if (!opts.keep && bot.currentWindow) {
        try {
          bot.closeWindow(bot.currentWindow);
        } catch {
          /* ignore */
        }
      }
      return { usedItem: customName(item) || item.name, trail, window: snapshot };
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

  // 【AI 主动探索】列出背包里疑似「菜单/可右键打开」的物品（有自定义名），作为探查候选。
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
  botInstance.openContainerAt = async (x, y, z) => {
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
    // openContainer 无内置超时（mineflayer 裸 await windowOpen 事件）：寻路失败后 bot 可能离容器
    // 几十格，右键包被服务器忽略，windowOpen 永不触发 → promise 永不落定，deposit 动作/前端请求
    // 以及脚本运行槽全部永久挂死。用 race 兜一个 12 秒上限，同时清理定时器并接住败者 rejection。
    const openPromise = bot.openContainer(block);
    openPromise.catch(() => {});
    let openTimer = null;
    try {
      const win = await Promise.race([
        openPromise,
        new Promise((_, reject) => {
          openTimer = setTimeout(
            () => reject(new Error("打开容器超时（12 秒）——可能距离过远或该方块不可交互")),
            12000,
          );
        }),
      ]);
      return serializeCurrent(win);
    } finally {
      if (openTimer) clearTimeout(openTimer);
    }
  };

  // —— 自动刷新 —— 服务端原地更新槽位（菜单翻页/按钮切换，不重开窗口）时，前端跟着刷新。
  let boundWin = null;
  let updateTimer = null;
  let closeTimer = null;

  const pushUpdate = () => {
    updateTimer = null;
    // 动画菜单（DeluxeMenus 闪烁图标等）会让 updateSlot 每 120ms 触发全量序列化+广播，
    // 脚本停在打开的菜单上时可持续数分钟。无人观看直接跳过（WINDOW_OPEN/CLOSE 照发，
    // 前端本就只在「GUI 面板打开着」时消费 update；新看客重开窗口走 ack 拉取）。
    if (!botInstance.hasWatchers()) return;
    if (bot.currentWindow) emit(ServerEvents.WINDOW_UPDATE, { window: serializeCurrent(bot.currentWindow) });
  };
  const scheduleUpdate = () => {
    if (updateTimer) return; // 合并连续 set_slot 为一次推送
    updateTimer = setTimeout(pushUpdate, 120);
  };
  const bindWindow = (win) => {
    if (boundWin === win) return;
    if (boundWin) boundWin.removeListener("updateSlot", scheduleUpdate);
    boundWin = win || null;
    if (boundWin) boundWin.on("updateSlot", scheduleUpdate);
  };

  const onOpen = (win) => {
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } // 取消即将发出的关闭：换子菜单不闪烁
    activeWinId = win?.id ?? null;
    activeWinAutomatedBy = resolveAutoSource();
    bindWindow(win);
    emit(ServerEvents.WINDOW_OPEN, { window: serializeCurrent(win) });
    botInstance.io.to(botInstance._room).to("admin").emit("log", {
      user: bot.username,
      ownerId: botInstance.config.ownerId,
      msg: `打开界面：${txt(win.title) || "容器"}`,
      time: new Date().toLocaleTimeString(),
    });
  };
  const onClose = () => {
    activeWinId = null;
    activeWinAutomatedBy = null;
    bindWindow(null);
    if (updateTimer) { clearTimeout(updateTimer); updateTimer = null; }
    // 延迟发关闭：若紧接着触发 windowOpen（换子菜单）则被取消，避免弹窗闪一下
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => { closeTimer = null; emit(ServerEvents.WINDOW_CLOSE, {}); }, 180);
  };
  bot.on("windowOpen", onOpen);
  bot.on("windowClose", onClose);

  botInstance.cleanupHooks = botInstance.cleanupHooks || [];
  botInstance.cleanupHooks.push(() => {
    const closingWinId = activeWinId ?? bot.currentWindow?.id;
    activeWinId = null;
    activeWinAutomatedBy = null;
    localAutoStack.length = 0;
    bot._client.removeListener("set_slot", onCursorSlot);
    bot.removeListener("windowOpen", onOpen);
    bot.removeListener("windowClose", onClose);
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
  });
};
