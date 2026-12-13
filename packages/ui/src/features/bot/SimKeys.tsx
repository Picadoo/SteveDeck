// 模拟按键：把"按下某个键"翻译成无头机器人对应的网络封包，服务器可感知。
// 移动/跳/蹲/跑 用 setControlState（持续态）；攻击/使用/换手/丢弃/选快捷栏是一次性动作。
// 桌面：物理键盘直控（useKeyboardControl，WASD 可同按）；屏幕按钮主要给手机/触屏。
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Gamepad2 } from "lucide-react";
import { Card } from "@/components/ui/primitives";
import { cmd } from "@/lib/engine";
import { useKeyboardControl } from "@/lib/useKeyboardControl";
import { useStore } from "@/store/useStore";
import { createViewerControls, type SendMovement } from "./viewerControls";
import { cn } from "@/lib/cn";
import type { BotSummary } from "@mcbot/protocol";
import { ServerMenu, serverMenuHint } from '@/adapters';

/** 单个键帽：tap 用 onClick；按住式（移动）用 onDown/onUp。 */
function Key({
  label,
  sub,
  onClick,
  onDown,
  onUp,
  active,
  disabled,
}: {
  label: ReactNode;
  sub?: string;
  onClick?: () => void;
  onDown?: () => void;
  onUp?: () => void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      onPointerDown={onDown}
      onPointerUp={onUp}
      onPointerLeave={onUp}
      onPointerCancel={onUp}
      onLostPointerCapture={onUp}
      className={cn(
        "flex min-h-9 touch-none select-none flex-col items-center justify-center rounded-md border py-2 text-xs font-medium leading-tight transition-colors",
        disabled
          ? "cursor-not-allowed border-border/40 text-muted/40"
          : active
            ? "border-accent bg-accent/15 text-accent"
            : "border-border bg-surface-2/60 hover:border-accent hover:bg-accent/10 active:bg-accent/20",
      )}
    >
      {label}
      {sub && <span className="text-[9px] font-normal text-muted">{sub}</span>}
    </button>
  );
}

export default function SimKeys({ bot, paused = false, keyboardPaused = false, onMovement }: {
  bot: BotSummary;
  paused?: boolean;
  keyboardPaused?: boolean;
  onMovement?: SendMovement;
}) {
  const connected = useStore(state => state.conn.status === "online");
  const disabled = !bot.online || !connected;
  const movementDisabled = disabled || paused;
  const hasMenuKey = bot.serverAdapter?.menu === true;
  const [sneak, setSneak] = useState(false);
  const [sprint, setSprint] = useState(false);
  const [slot, setSlot] = useState(0);

  // 桌面物理键盘直控（仅在当前页可见且未与 3D 操控/放大弹窗竞争时启用；输入框打字自动让路）
  const controls = useMemo(() => createViewerControls(onMovement ?? (states => void cmd.control.set(bot.id, states))), [bot.id, onMovement]);
  useKeyboardControl(bot.id, !movementDisabled && !keyboardPaused, controls.keys);

  useEffect(() => {
    if (movementDisabled) return;
    const reset = () => {
      controls.release();
      setSneak(false);
      setSprint(false);
    };
    const onVisibilityChange = () => {
      if (document.hidden) reset();
    };
    window.addEventListener("blur", reset);
    window.addEventListener("stevedeck:modal-open", reset);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", reset);
      window.removeEventListener("stevedeck:modal-open", reset);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      reset();
    };
  }, [controls, movementDisabled]);

  const set = controls.touch;
  const tap = (action: "attack" | "use" | "swap" | "drop" | "slot", s?: number) => {
    if (!disabled) cmd.control.tap(bot.id, action, s);
  };
  const toggleSneak = () => {
    setSneak(!sneak);
    set({ sneak: !sneak });
  };
  const toggleSprint = () => {
    setSprint(!sprint);
    set({ sprint: !sprint });
  };

  return (
    <Card className="p-4">
      <h3 className="mb-1 flex items-center gap-1.5 text-sm font-semibold">
        <Gamepad2 className="h-4 w-4 text-accent" /> 模拟按键
      </h3>
      <p className="mb-3 text-[11px] leading-relaxed text-muted">
        <b>电脑：直接用键盘</b>——WASD 移动（可同按，边走边跳没问题）、空格跳、Shift 蹲、
        <b>R 跑</b>（不用 Ctrl，浏览器里 Ctrl+W 会关窗口）、1-9 选栏、F 换手、Q 丢弃；在输入框打字时自动让路。
        下面的按钮主要给<b>手机/触屏</b>用，移动键按住才走。
        {hasMenuKey && <>{serverMenuHint(bot)}</>}
      </p>

      {/* 移动（按住）+ 跳/蹲/跑 */}
      <div className="mb-2.5">
        <div className="mb-1 text-[10px] font-medium text-muted">移动（按住）· 姿态（开关）</div>
        <div className="grid grid-cols-5 gap-1">
          <span />
          <Key label="W" onDown={() => set({ forward: true })} onUp={() => set({ forward: false })} disabled={movementDisabled} />
          <span />
          <Key label="跳" sub="Space" onClick={controls.tapJump} disabled={movementDisabled} />
          <Key label="蹲" sub="Shift" onClick={toggleSneak} active={sneak} disabled={movementDisabled} />
          <Key label="A" onDown={() => set({ left: true })} onUp={() => set({ left: false })} disabled={movementDisabled} />
          <Key label="S" onDown={() => set({ back: true })} onUp={() => set({ back: false })} disabled={movementDisabled} />
          <Key label="D" onDown={() => set({ right: true })} onUp={() => set({ right: false })} disabled={movementDisabled} />
          <Key label="跑" sub="R" onClick={toggleSprint} active={sprint} disabled={movementDisabled} />
          <span />
        </div>
      </div>

      {/* 动作（点一下） */}
      <div className="mb-2.5">
        <div className="mb-1 text-[10px] font-medium text-muted">动作（点一下）</div>
        <div className="grid grid-cols-4 gap-1">
          <Key label="攻击" sub="左键" onClick={() => tap("attack")} disabled={disabled} />
          <Key label="使用" sub="右键" onClick={() => tap("use")} disabled={disabled} />
          <Key label="换手" sub="F" onClick={() => tap("swap")} disabled={disabled} />
          <Key label="丢弃" sub="Q" onClick={() => tap("drop")} disabled={disabled} />
        </div>
      </div>

      {hasMenuKey && <ServerMenu key={bot.id} bot={bot} />}

      {/* 选快捷栏 1-9 */}
      <div>
        <div className="mb-1 text-[10px] font-medium text-muted">选快捷栏</div>
        <div className="grid grid-cols-9 gap-1">
          {Array.from({ length: 9 }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 固定 9 格快捷栏，下标即槽位号
            <Key key={i}
              label={i + 1}
              active={slot === i}
              disabled={disabled}
              onClick={() => {
                setSlot(i);
                tap("slot", i);
              }}
            />
          ))}
        </div>
      </div>
    </Card>
  );
}
