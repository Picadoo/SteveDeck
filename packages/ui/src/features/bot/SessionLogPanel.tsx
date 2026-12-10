import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import { clearBotSessions, fetchBotSessions } from "@/lib/engine";
import { fmtDailyMinutes, fmtUptime } from "@/lib/format";
import { useConfirmClick } from "@/lib/useConfirmClick";
import { useStore } from "@/store/useStore";
import { cn } from "@/lib/cn";
import type { BotSessionHistory, LogLine } from "@mcbot/protocol";
import {
  computeOfflineGapSec,
  extractFallbackSessionsFromLogs,
  filterSessionRecords,
  formatSessionRange,
  sessionReasonLabel,
} from "./sessionLogView";

function reasonToneClass(reason?: string | null): { dot: string; text: string } {
  if (reason === "kick" || reason === "error") return { dot: "bg-danger", text: "text-danger" };
  if (reason === "timeout" || reason === "restart") return { dot: "bg-warning", text: "text-warning" };
  return { dot: "bg-muted/70", text: "text-muted" };
}

export default function SessionLogPanel({
  botId,
  filterTerms,
  logs,
}: {
  botId: string;
  filterTerms: string[];
  logs: LogLine[];
}) {
  const online = useStore((s) => s.bots.find((b) => b.id === botId)?.online ?? false);
  const reconnecting = useStore((s) => s.bots.find((b) => b.id === botId)?.reconnecting ?? false);
  const todayOnlineSec = useStore((s) => s.bots.find((b) => b.id === botId)?.todayOnlineSec ?? 0);
  const botHost = useStore((s) => s.bots.find((b) => b.id === botId)?.host ?? "");
  const pushToast = useStore((s) => s.pushToast);

  const [history, setHistory] = useState<BotSessionHistory | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [loading, setLoading] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchBotSessions(botId);
      if (data) {
        setHistory(data);
        setUnsupported(false);
      } else {
        setHistory(null);
        setUnsupported(true);
      }
      setNowMs(Date.now());
    } finally {
      setLoading(false);
    }
  }, [botId]);

  useEffect(() => {
    void load();
  }, [load, online]);

  useEffect(() => {
    const t = setInterval(() => {
      void load();
    }, 30_000);
    return () => clearInterval(t);
  }, [load]);

  const hasOpenSession = !!history?.sessions.some((s) => s.offlineAt === null);
  useEffect(() => {
    if (!online && !hasOpenSession) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [online, hasOpenSession]);

  const confirmClear = useConfirmClick(
    async () => {
      const ok = await clearBotSessions(botId);
      if (ok) {
        pushToast("已清空已结束的连接记录", "success");
        await load();
      } else {
        pushToast("清空失败（请检查引擎版本或网络）", "error");
      }
    },
    2500,
    botId,
  );

  const records = history?.sessions ?? [];
  const filtered = useMemo(
    () => filterSessionRecords(records, filterTerms, nowMs),
    [records, filterTerms, nowMs],
  );

  const activeSession = records.find((r) => r.offlineAt === null);
  const currentOnlineSec = activeSession ? Math.max(0, Math.floor((nowMs - activeSession.onlineAt) / 1000)) : null;
  const lastClosed = records.find((r) => r.offlineAt !== null);
  const offlineAgoSec =
    !online && lastClosed?.offlineAt != null ? Math.max(0, Math.floor((nowMs - lastClosed.offlineAt) / 1000)) : null;

  const fallbackEvents = useMemo(
    () => (unsupported ? extractFallbackSessionsFromLogs(logs) : []),
    [unsupported, logs],
  );

  const statusText = online
    ? currentOnlineSec != null
      ? `在线 ${fmtUptime(currentOnlineSec)}`
      : "在线"
    : reconnecting
      ? `重连中${offlineAgoSec != null ? ` · 离线 ${fmtUptime(offlineAgoSec)}` : ""}`
      : `离线${offlineAgoSec != null ? ` · ${fmtUptime(offlineAgoSec)} 前` : ""}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-surface-2/40 text-xs">
      {/* 顶部紧凑状态栏，与日志正文共用同一外框，告别多层卡片嵌套 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-surface/40 px-3 py-1.5 text-[11px]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted">
          <span className="inline-flex items-center gap-1.5 font-medium text-fg">
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                online ? "bg-success" : reconnecting ? "bg-warning" : "bg-muted/60",
              )}
            />
            {statusText}
          </span>
          <span aria-hidden className="text-border">·</span>
          <span>
            今日 <span className="font-mono font-medium text-fg">{fmtDailyMinutes(history?.todayOnlineSec ?? todayOnlineSec)}</span>
          </span>
          {!unsupported && (
            <>
              <span aria-hidden className="text-border">·</span>
              <span className="font-mono">
                {filtered.length}
                {filtered.length !== records.length ? `/${records.length}` : ""} 条
              </span>
            </>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={loading}
            onClick={() => void load()}
            title="刷新连接记录"
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-50"
          >
            <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} />
            <span>刷新</span>
          </button>
          {!unsupported && records.some((r) => r.offlineAt !== null) && (
            <button
              type="button"
              onClick={confirmClear.onClick}
              title="清空已结束的历史（保留当前在线会话）"
              className={cn(
                "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors hover:bg-surface-2",
                confirmClear.arming ? "text-danger" : "text-muted hover:text-fg",
              )}
            >
              <Trash2 className="h-3 w-3" />
              <span>{confirmClear.arming ? "确认清空?" : "清空"}</span>
            </button>
          )}
        </div>
      </div>

      {/* 高密度流式记录列表 */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading && !history && !unsupported ? (
          <div className="flex h-full items-center justify-center py-8 text-muted">加载连接记录…</div>
        ) : unsupported ? (
          <div className="divide-y divide-border/40 font-mono text-[11px]">
            <div className="bg-surface/30 px-3 py-1.5 font-sans text-[11px] text-muted">
              当前引擎暂未开启持久化连接记录，已从近期日志提取进退服轨迹：
            </div>
            {fallbackEvents.length === 0 ? (
              <div className="py-8 text-center font-sans text-xs text-muted">暂无近期连接事件</div>
            ) : (
              fallbackEvents.map((ev) => (
                <div key={ev.id} className="flex items-center gap-2.5 px-3 py-1.5 hover:bg-surface/50">
                  <span
                    className={cn(
                      "inline-flex w-[3.2rem] shrink-0 items-center gap-1.5 font-sans",
                      ev.kind === "online" ? "text-success" : "text-warning",
                    )}
                  >
                    <span className={cn("h-1.5 w-1.5 rounded-full", ev.kind === "online" ? "bg-success" : "bg-warning")} />
                    {ev.kind === "online" ? "上线" : "退出"}
                  </span>
                  <span className="shrink-0 tabular-nums text-muted">{ev.time}</span>
                  <span className="min-w-0 flex-1 truncate">{ev.text}</span>
                </div>
              ))
            )}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-full items-center justify-center py-8 text-muted">
            {filterTerms.length > 0 ? "没有匹配的连接记录" : "暂无连接记录（上线或掉线后自动记入）"}
          </div>
        ) : (
          <div className="divide-y divide-border/40 font-mono text-[11px]">
            {filtered.map((rec) => {
              const origIdx = records.indexOf(rec);
              const older = origIdx >= 0 ? records[origIdx + 1] : undefined;
              const gapSec = computeOfflineGapSec(rec, older);
              const isOpen = rec.offlineAt === null;
              const durSec = isOpen
                ? Math.max(0, Math.floor((nowMs - rec.onlineAt) / 1000))
                : rec.durationSec;
              const tone = isOpen ? { dot: "bg-success", text: "text-success" } : reasonToneClass(rec.reason);
              const statusLabel = isOpen ? "在线中" : sessionReasonLabel(rec.reason);
              const extraNote = rec.detail || (rec.host && botHost && rec.host !== botHost ? rec.host : "");

              return (
                <div
                  key={rec.id}
                  className={cn(
                    "flex flex-wrap items-center gap-x-2.5 gap-y-0.5 px-3 py-1.5 transition-colors hover:bg-surface/60",
                    isOpen && "border-l-2 border-l-success bg-success/5",
                  )}
                >
                  <span className={cn("inline-flex w-[4.5rem] shrink-0 items-center gap-1.5 font-sans font-medium", tone.text)}>
                    <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", tone.dot)} />
                    <span className="truncate">{statusLabel}</span>
                  </span>
                  <span
                    className="shrink-0 tabular-nums text-fg"
                    title={rec.recovered ? "引擎异常退出后按最近在线心跳推算的结束时间" : undefined}
                  >
                    {formatSessionRange(rec.onlineAt, rec.offlineAt, nowMs)}
                    {rec.recovered ? " ~" : ""}
                  </span>
                  {extraNote && (
                    <span className="min-w-0 flex-1 truncate font-sans text-muted" title={extraNote}>
                      {extraNote}
                    </span>
                  )}
                  <span className="ml-auto flex shrink-0 items-center gap-2 tabular-nums">
                    {gapSec !== null && gapSec > 0 && (
                      <span className="text-[10px] text-muted" title="距上次断开重连间隔">
                        间隔 {fmtUptime(gapSec)}
                      </span>
                    )}
                    <span className={cn("font-medium", isOpen ? "text-success" : "text-fg")}>
                      {fmtUptime(durSec)}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
