import { useEffect, useRef, useState } from "react";
import { useStore } from "@/store/useStore";
import { cn } from "@/lib/cn";
import McText from "@/components/McText";
import { mcPlain } from "@/lib/format";
import {
  appendOverlayLines,
  filterOverlayLinesByChannels,
  pruneExpiredOverlayLines,
  type FloatOverlayLine,
  type ViewerChatChannel,
  type ViewerChatSize,
} from "./viewerOverlayConfig";

/**
 * 悬浮字幕：把最近的聊天/actionbar/错误日志浮在交互画面上（实时视角、服务器菜单窗口），
 * 几秒后淡出——点菜单/发指令时不用切去控制台就能看到服务器的反馈，和游戏内聊天框一个体感。
 *
 * 实现要点：
 * - 只播「挂载之后新到」的行（挂载时把游标推到最新 seq），不回放历史；
 * - LogLine.time 是格式化字符串，没有毫秒戳——到达时间由本组件用 Date.now() 记账；
 * - pointer-events-none：纯展示层，绝不挡画面/菜单的点击；
 * - 支持按视角配置裁剪最大行数、停留时长、最大宽度、字号与消息来源。
 */

const SIZE_CLASS: Record<ViewerChatSize, string> = {
  xs: "px-1.5 py-0.5 text-[10px] leading-4",
  sm: "px-2 py-0.5 text-[11px] leading-[1.15rem]",
  md: "px-2 py-0.5 text-[12px] leading-5",
};

export interface ChatOverlayProps {
  botId: string;
  className?: string;
  enabled?: boolean;
  maxLines?: number;
  showMs?: number;
  maxWidthPct?: number;
  size?: ViewerChatSize;
  channels?: {
    chat: boolean;
    actionbar: boolean;
    error: boolean;
  };
}

export default function ChatOverlay({
  botId,
  className,
  enabled = true,
  maxLines = 6,
  showMs = 8000,
  maxWidthPct = 85,
  size = "md",
  channels,
}: ChatOverlayProps) {
  const logs = useStore((s) => s.logs[botId]);
  const [lines, setLines] = useState<FloatOverlayLine[]>([]);
  const [now, setNow] = useState(() => Date.now());
  // 挂载时跳过既有历史：游标起点 = 当前最新 seq
  const cursorRef = useRef<number | null>(null);
  const prevBotIdRef = useRef(botId);

  const showChat = channels?.chat ?? true;
  const showActionbar = channels?.actionbar ?? true;
  const showError = channels?.error ?? true;
  const active = enabled && (showChat || showActionbar || showError);

  useEffect(() => {
    const list = logs ?? [];
    if (prevBotIdRef.current !== botId) {
      prevBotIdRef.current = botId;
      cursorRef.current = list.length ? (list[list.length - 1].seq ?? 0) : 0;
      setLines((prev) => (prev.length ? [] : prev));
      return;
    }
    if (!active) {
      cursorRef.current = list.length ? (list[list.length - 1].seq ?? 0) : 0;
      setLines((prev) => (prev.length ? [] : prev));
      return;
    }
    if (cursorRef.current === null) {
      cursorRef.current = list.length ? (list[list.length - 1].seq ?? 0) : 0;
      return;
    }
    const fresh: FloatOverlayLine[] = [];
    const t = Date.now();
    for (let i = list.length - 1; i >= 0; i--) {
      const l = list[i];
      const seq = l.seq ?? 0;
      if (seq <= cursorRef.current) break;
      const level = l.level ?? "info";
      // 聊天/actionbar 是「点菜单的效果」主体；error 是出错反馈。info 噪声大（模块日志），不上字幕。
      if (
        (level === "chat" && showChat) ||
        (level === "actionbar" && showActionbar) ||
        (level === "error" && showError)
      ) {
        fresh.push({ seq, text: l.text, level: level as ViewerChatChannel, bornAt: t });
      }
    }
    if (list.length) cursorRef.current = list[list.length - 1].seq ?? cursorRef.current;
    if (fresh.length) {
      fresh.reverse();
      setLines((prev) => appendOverlayLines(prev, fresh, maxLines));
    }
  }, [botId, logs, active, showChat, showActionbar, showError, maxLines]);

  useEffect(() => {
    setLines((prev) => (prev.length > maxLines ? prev.slice(-maxLines) : prev));
  }, [maxLines]);

  useEffect(() => {
    setLines((prev) =>
      filterOverlayLinesByChannels(prev, {
        chat: showChat,
        actionbar: showActionbar,
        error: showError,
      }),
    );
  }, [showChat, showActionbar, showError]);

  useEffect(() => {
    const cur = Date.now();
    setNow(cur);
    setLines((prev) => pruneExpiredOverlayLines(prev, cur, showMs));
  }, [showMs]);

  // 有字幕在场时才走 500ms 心跳做老化/淡出，空场零开销；按布尔存在态依赖，避免每来一条消息重建定时器
  const hasLines = lines.length > 0;
  useEffect(() => {
    if (!hasLines) return;
    const t = setInterval(() => {
      const cur = Date.now();
      setNow(cur);
      setLines((prev) => pruneExpiredOverlayLines(prev, cur, showMs));
    }, 500);
    return () => clearInterval(t);
  }, [hasLines, showMs]);

  if (!active || !lines.length) return null;
  const fadeMs = Math.min(1500, Math.floor(showMs * 0.35));

  return (
    <div
      style={{ maxWidth: `${maxWidthPct}%` }}
      className={cn(
        "pointer-events-none absolute bottom-2 left-2 z-[16] flex flex-col items-start gap-0.5",
        className,
      )}
    >
      {lines.map((l) => {
        const age = now - l.bornAt;
        const opacity = fadeMs > 0 && age > showMs - fadeMs ? Math.max(0, (showMs - age) / fadeMs) : 1;
        return (
          <div
            key={l.seq}
            style={{ opacity, transition: "opacity 0.4s linear" }}
            className={cn(
              "max-w-full truncate rounded bg-black/55 text-white shadow",
              SIZE_CLASS[size],
              l.level === "actionbar" && "text-amber-200",
              l.level === "error" && "text-rose-300",
            )}
            title={mcPlain(l.text)}
          >
            {/* 服务器消息常带 §色码：McText 渲染成彩色（字幕始终深底，onDark 提亮过暗色） */}
            <McText text={l.text} onDark />
          </div>
        );
      })}
    </div>
  );
}
