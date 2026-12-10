import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { RefreshCw, Hand, Bot, Eye, Minimize2, Maximize2, AlertTriangle, X } from "lucide-react";
import { useStore } from "@/store/useStore";
import { cmd } from "@/lib/engine";
import Modal from "@/components/ui/Modal";
import { Button } from "@/components/ui/primitives";
import McText from "@/components/McText";
import ChatOverlay from "./ChatOverlay";
import { ItemIcon } from "@/components/ItemIcon";
import { MC_TIP_CLASS, McItemTipBody } from "./inventory/McItemTip";
import { mcPlain } from "@/lib/format";
import { useConfirmClick } from "@/lib/useConfirmClick";
import { cn } from "@/lib/cn";
import { resolveGuiWindowMode } from "./guiWindowState";
import type { BotSummary, WindowSlot } from "@mcbot/protocol";

type Hover = { it: WindowSlot; x: number; y: number };

// 数字描边（仿原版数量角标）
const NUM_SHADOW = "1px 1px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000";

/** 服务器打开的窗口/GUI（箱子、菜单）——脚本操作时非阻塞条提示防打断，人工操作时弹窗点击 */
export default function GuiWindow({ bot }: { bot: BotSummary }) {
  // 键优先 bot.id；回退 username 兼容无 _bid 的旧引擎（与 engine.ts 存储键、store.removeBot 双键清理一致）
  const win = useStore((s) => s.windows[bot.id] ?? s.windows[bot.username]);
  const connUrl = useStore((s) => s.conn.url);
  const pushToast = useStore((s) => s.pushToast);
  const [hover, setHover] = useState<Hover | null>(null);
  const [clicking, setClicking] = useState(false);
  const [autoExpanded, setAutoExpanded] = useState(false);
  const [manualMinimized, setManualMinimized] = useState(false);
  const clickPending = useRef(false);

  const hasWin = !!win;
  useEffect(() => {
    setAutoExpanded(false);
    setManualMinimized(false);
  }, [bot.id, hasWin]);

  // 离线清空旧窗口状态；上线/切换号后主动拉取最新快照，避免重连后跳过同步或关闭旧界面
  useEffect(() => {
    if (!bot.online) {
      useStore.getState().setWindow(bot.id, null);
      if (bot.username) useStore.getState().setWindow(bot.username, null);
      return;
    }
    let cancelled = false;
    (async () => {
      const r = await cmd.window.get(bot.id);
      if (!cancelled && r.ok) useStore.getState().setWindow(bot.id, r.data ?? null);
    })();
    return () => {
      cancelled = true;
    };
  }, [bot.id, bot.username, bot.online]);

  // UIFEAT-6：hover 每像素 setState（+ItemTip 重算布局）→ rAF 合并到每帧最多一次。
  const hoverRafRef = useRef<number | null>(null);
  const hoverRef = useRef<Hover | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const doClose = () => {
    if (hoverRafRef.current != null) {
      cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = null;
    }
    setHover(null);
  };
  const cancelClose = () => {
    if (closeTimerRef.current != null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };
  // 离开物品 150ms 后才关：留出把鼠标移到提示框上的宽限期，长 lore 可悬停滚动看全。
  const scheduleClose = () => {
    if (closeTimerRef.current != null) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      doClose();
    }, 150);
  };
  const onHover = (h: Hover | null) => {
    hoverRef.current = h;
    if (h === null) {
      scheduleClose();
      return;
    }
    cancelClose(); // 移到物品上：取消待关闭
    if (hoverRafRef.current != null) return;
    hoverRafRef.current = requestAnimationFrame(() => {
      hoverRafRef.current = null;
      setHover(hoverRef.current);
    });
  };
  useEffect(() => () => {
    if (hoverRafRef.current != null) cancelAnimationFrame(hoverRafRef.current);
    if (closeTimerRef.current != null) clearTimeout(closeTimerRef.current);
  }, []);

  const setWin = useStore.getState().setWindow;
  const closeGameWindow = () => {
    doClose();
    cmd.window.close(bot.id, win?.id);
    setWin(bot.id, null);
  };
  const confirmCloseAuto = useConfirmClick(closeGameWindow, 2500, `${bot.id}:${win?.id ?? ""}`);

  const mode = resolveGuiWindowMode(win, autoExpanded, manualMinimized);
  if (mode === "hidden" || !win) return null;

  const isAutomated = !!win.automated;
  const collapseAuto = () => {
    doClose();
    setAutoExpanded(false);
  };
  const minimizeManual = () => {
    doClose();
    setManualMinimized(true);
  };

  if (mode === "banner") {
    return (
      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-1.5 text-xs",
          isAutomated
            ? "border-accent/30 bg-accent/10 text-fg"
            : "border-border bg-surface-2/60 text-fg",
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          {isAutomated ? (
            <Bot className="h-3.5 w-3.5 shrink-0 text-accent" />
          ) : (
            <Maximize2 className="h-3.5 w-3.5 shrink-0 text-muted" />
          )}
          <span className="truncate">
            {isAutomated
              ? `${win.automatedBy || "自动任务"} 正在操作界面「${win.title}」`
              : `界面已打开「${win.title}」`}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {isAutomated ? (
            <Button type="button" size="sm" variant="secondary" onClick={() => setAutoExpanded(true)}>
              <Eye className="h-3.5 w-3.5" /> 查看画面
            </Button>
          ) : (
            <>
              <Button type="button" size="sm" variant="secondary" onClick={() => setManualMinimized(false)}>
                <Maximize2 className="h-3.5 w-3.5" /> 展开
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={closeGameWindow}>
                <X className="h-3.5 w-3.5" /> 关闭界面
              </Button>
            </>
          )}
        </div>
      </div>
    );
  }

  const texBase = `${connUrl.replace(/\/+$/, "")}/textures/${bot.version || "1.12.2"}`;
  const click = async (slot: number, button = 0, mode = 0) => {
    if (clickPending.current) return; // 同一渲染帧内的连点也必须拦住
    clickPending.current = true;
    setHover(null);
    setClicking(true);
    try {
      const r = await cmd.window.click(bot.id, slot, button, mode, win.id);
      if (r.ok) setWin(bot.id, r.data ?? null);
      else {
        const fresh = await cmd.window.get(bot.id);
        if (fresh.ok) setWin(bot.id, fresh.data ?? null);
        pushToast(r.error || "点击失败", "error");
      }
    } finally {
      clickPending.current = false;
      setClicking(false);
    }
  };
  const refresh = async () => {
    const r = await cmd.window.get(bot.id);
    if (r.ok) setWin(bot.id, r.data ?? null);
    else pushToast(r.error || "刷新失败", "error");
  };

  const total = win.slotCount;
  const split =
    win.inventoryStart && win.inventoryStart > 0 && win.inventoryStart < total
      ? win.inventoryStart
      : total;
  const container = win.slots.slice(0, split);
  const backpack = win.slots.slice(split);

  return (
    <Modal
      open
      onClose={isAutomated ? collapseAuto : closeGameWindow}
      title={win.title}
      size="lg"
      zIndexClass="z-[60]"
      footer={
        <>
          <Button type="button" variant="ghost" onClick={refresh}>
            <RefreshCw className="h-3.5 w-3.5" /> 刷新
          </Button>
          {isAutomated ? (
            <>
              <Button type="button" variant="secondary" onClick={collapseAuto}>
                <Minimize2 className="h-3.5 w-3.5" /> 收起（不关游戏窗口）
              </Button>
              <Button
                type="button"
                variant={confirmCloseAuto.arming ? "danger" : "ghost"}
                onClick={confirmCloseAuto.onClick}
              >
                {confirmCloseAuto.arming ? "确认关闭游戏窗口?" : "强制关闭窗口"}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" onClick={minimizeManual}>
                <Minimize2 className="h-3.5 w-3.5" /> 先收起
              </Button>
              <Button type="button" variant="secondary" onClick={closeGameWindow}>
                关闭界面
              </Button>
            </>
          )}
        </>
      }
    >
      {isAutomated && (
        <div className="mb-2.5 flex items-start gap-2 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-[11px] text-fg">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
          <span>
            {win.automatedBy || "自动任务"} 正在操作此界面；点空白处或「收起」不会中断脚本，手动点击槽位可能干扰自动流程。
          </span>
        </div>
      )}
      <p className="mb-2.5 text-[11px] text-muted">
        左键点/拿起 · 右键拿一半/放一个 · Shift+左键快速移动 · 悬浮看详情（菜单按钮直接点即可）
      </p>
      {/* 光标上拿着的物品：拿起后显示在此，点任意目标格即放下，可放进符文/宝石镶嵌等指定孔位 */}
      {win.cursor && (
        <div className="mb-2.5 flex items-center gap-2 rounded-lg border border-accent/50 bg-accent/10 px-3 py-2">
          <Hand className="h-4 w-4 shrink-0 text-accent" />
          <span className="shrink-0 text-[11px] font-medium text-accent">手里拿着</span>
          <ItemIcon texture={win.cursor.id} base={texBase} size={24} />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            <McText text={win.cursor.display || win.cursor.name} />
            {win.cursor.count > 1 && <span className="ml-1 text-[11px] text-muted">×{win.cursor.count}</span>}
          </span>
          <span className="hidden shrink-0 text-[10px] text-muted sm:inline">点目标格放下 · 右键放一个</span>
        </div>
      )}
      <SlotGrid slots={container} texBase={texBase} onClick={click} onHover={onHover} disabled={clicking} />
      {split < total && backpack.length > 0 && (
        <>
          <div className="mb-1.5 mt-3 text-[11px] font-medium text-muted">你的背包</div>
          <SlotGrid slots={backpack} base={split} texBase={texBase} onClick={click} onHover={onHover} disabled={clicking} />
        </>
      )}

      {/* 悬浮字幕：点菜单后服务器的聊天反馈直接浮在窗口上，不用关窗去翻控制台（bottom-14 避开底部按钮条） */}
      <ChatOverlay botId={bot.id} className="bottom-14" />
      {hover && <ItemTip hover={hover} onEnter={cancelClose} onLeave={doClose} />}
    </Modal>
  );
}

function SlotGrid({
  slots,
  base = 0,
  texBase,
  onClick,
  onHover,
  disabled,
}: {
  slots: (WindowSlot | null)[];
  base?: number;
  texBase: string;
  onClick: (slot: number, button?: number, mode?: number) => void;
  onHover: (h: Hover | null) => void;
  disabled?: boolean;
}) {
  return (
    <div className="grid grid-cols-9 gap-1">
      {slots.map((it, i) => {
        const slotIdx = base + i;
        // 菜单里常见的玻璃板/有色玻璃只是装饰边框，弱化显示、不参与悬浮
        const filler = !!it && /glass_pane|stained_glass/i.test(it.id || "");
        const active = !!it && !filler;
        return (
          <button type="button"
            disabled={disabled}
            key={slotIdx}
            onClick={(e) => onClick(slotIdx, 0, e.shiftKey ? 1 : 0)}
            onContextMenu={(e) => {
              e.preventDefault();
              onClick(slotIdx, 1, 0);
            }}
            onMouseMove={active ? (e) => onHover({ it: it!, x: e.clientX, y: e.clientY }) : undefined}
            onMouseLeave={active ? () => onHover(null) : undefined}
            aria-label={it ? `格子 ${slotIdx}：${mcPlain(it.display || it.name || it.id || "物品")}` : `空格子 ${slotIdx}`}
            className={cn(
              "relative flex aspect-square items-center justify-center rounded border p-0.5 transition-colors",
              // 空格也可点：手里拿着东西时点空格=放下（之前 disabled 导致光标物品放不进空位）
              !it
                ? "border-border/30 bg-surface-2/20 hover:border-accent/60 hover:bg-accent/5"
                : filler
                  ? "cursor-default border-border/20 bg-surface-2/30 opacity-60"
                  : "border-border bg-surface-2/70 hover:border-accent hover:bg-accent/10",
            )}
          >
            {/* 渲染所有有 id 的物品(含玻璃板边框，贴图弱化显示)；悬浮仍只给非装饰项 */}
            {/* fill：9 列格子随屏宽缩放（手机竖屏整屏放下不溢出），桌面封顶 30px 维持原样 */}
            {it && <ItemIcon texture={it.id} base={texBase} size={30} fill />}
            {it && it.count > 1 && (
              <span
                className="pointer-events-none absolute -bottom-px right-0.5 text-[10px] font-bold tabular-nums text-white"
                style={{ textShadow: NUM_SHADOW }}
              >
                {it.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** MC 风格悬浮看板：彩色名 + 附魔 + 完整 Lore + 物品 id；跟随光标、自适应不被截断 */
function ItemTip({ hover, onEnter, onLeave }: { hover: Hover; onEnter: () => void; onLeave: () => void }) {
  const { it } = hover;
  const ref = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ left: -9999, top: -9999 });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const m = 12;
    const safeBottom = window.innerHeight - m;
    let left = hover.x + 16;
    if (left + w > window.innerWidth - m) left = Math.max(m, hover.x - w - 16);
    let top = hover.y + 16;
    if (top + h > safeBottom) top = hover.y - h - 12;
    if (top < m) top = m;
    setStyle({ left, top, maxHeight: safeBottom - top });
  }, [hover.x, hover.y, it]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 悬浮提示的悬停保持（防止移入提示时消失），无点击语义
    <div
      ref={ref}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      className={cn("fixed z-[100] max-w-[18rem] overflow-y-auto overscroll-contain", MC_TIP_CLASS)}
      style={style}
    >
      <McItemTipBody
        name={it.display || it.name || ""}
        count={it.count}
        enchants={it.enchants}
        lore={it.lore}
        texture={it.id}
      />
    </div>
  );
}
