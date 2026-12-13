import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";

/** 虚拟摇杆：拖动手柄输出归一化向量 {x,y}∈[-1,1]（y 向上为负，符合屏幕坐标）。松手回中并输出 {0,0}。 */
export default function Joystick({
  size = 116,
  onVector,
  className,
}: {
  size?: number;
  onVector: (v: { x: number; y: number }) => void;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const active = useRef<number | null>(null);
  const [knob, setKnob] = useState({ x: 0, y: 0 });

  const radius = size / 2;
  const knobSize = size * 0.4;
  const maxDist = radius - knobSize / 2;

  function move(clientX: number, clientY: number) {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    let dx = clientX - cx;
    let dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > maxDist && dist > 0) {
      dx = (dx / dist) * maxDist;
      dy = (dy / dist) * maxDist;
    }
    setKnob({ x: dx, y: dy });
    onVector({ x: dx / maxDist, y: dy / maxDist });
  }
  function end({ pointerId }: { pointerId: number }) {
    if (active.current !== pointerId) return;
    active.current = null;
    setKnob({ x: 0, y: 0 });
    onVector({ x: 0, y: 0 });
  }

  return (
    <div
      ref={ref}
      onPointerDown={(e) => {
        if (active.current !== null) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        active.current = e.pointerId;
        move(e.clientX, e.clientY);
      }}
      onPointerMove={(e) => active.current === e.pointerId && move(e.clientX, e.clientY)}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      className={cn(
        "pointer-events-auto relative touch-none select-none rounded-full border border-white/20 bg-black/35 backdrop-blur-sm",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <div
        className="absolute rounded-full bg-white/80 shadow-lg active:bg-white"
        style={{
          width: knobSize,
          height: knobSize,
          left: radius - knobSize / 2 + knob.x,
          top: radius - knobSize / 2 + knob.y,
          transition: active.current !== null ? "background 150ms" : "left 150ms ease-out, top 150ms ease-out, background 150ms",
        }}
      />
    </div>
  );
}

/** 按住持续触发的按钮（如转向、跳跃）：按下触发一次并按 interval 重复，松开触发 onRelease。 */
export function HoldButton({
  onTick,
  onPress,
  onRelease,
  interval = 90,
  disabled,
  className,
  title,
  children,
}: {
  onTick?: () => void;
  onPress?: () => void;
  onRelease?: () => void;
  interval?: number;
  disabled?: boolean;
  className?: string;
  title?: string;
  children: ReactNode;
}) {
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const held = useRef<number | null>(null);
  const onReleaseRef = useRef(onRelease);
  onReleaseRef.current = onRelease;
  const start = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (disabled || held.current !== null) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    held.current = event.pointerId;
    onPress?.();
    if (onTick) {
      onTick();
      if (!timer.current) timer.current = setInterval(onTick, interval);
    }
  };
  const stop = ({ pointerId }: { pointerId: number }) => {
    if (held.current !== pointerId) return;
    held.current = null;
    if (timer.current) {
      clearInterval(timer.current);
      timer.current = null;
    }
    onRelease?.();
  };
  // UIFEAT-1：卸载时若仍在持握（切 tab/关弹窗/walk 翻 false 导致移除），清 interval 并补发停止指令，
  // 否则 onPointerUp 不会触发于已移除元素 → interval 永远调 onTick（bot 一直转）+ 定时器泄漏。
  useEffect(
    () => () => {
      if (timer.current) {
        clearInterval(timer.current);
        timer.current = null;
      }
      if (held.current !== null) {
        held.current = null;
        onReleaseRef.current?.();
      }
    },
    [],
  );
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onPointerLeave={stop}
      className={cn(
        "pointer-events-auto flex touch-none select-none items-center justify-center transition-transform active:scale-95 disabled:opacity-40",
        className,
      )}
    >
      {children}
    </button>
  );
}
