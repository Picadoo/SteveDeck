import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import { Button, Badge } from "@/components/ui/primitives";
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
  formatSessionTime,
  sessionReasonLabel,
} from "./sessionLogView";

function reasonTone(reason?: string | null): "success" | "warning" | "danger" | "neutral" {
  if (reason === "kick" || reason === "error") return "danger";
  if (reason === "timeout" || reason === "restart") return "warning";
  return "neutral";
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
        pushToast("已清空已结束的上下线记录", "success");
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

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-2/40 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {online ? (
            <Badge tone="success">
              在线中{currentOnlineSec != null ? ` · 已持续 ${fmtUptime(currentOnlineSec)}` : ""}
            </Badge>
          ) : reconnecting ? (
            <Badge tone="warning">
              重连中{offlineAgoSec != null ? ` · 离线 ${fmtUptime(offlineAgoSec)}` : ""}
            </Badge>
          ) : (
            <Badge tone="neutral">
              离线{offlineAgoSec != null ? ` · 距上次退出 ${fmtUptime(offlineAgoSec)}` : ""}
            </Badge>
          )}
          <span className="text-muted">
            今日在线 <span className="font-medium text-fg">{fmtDailyMinutes(history?.todayOnlineSec ?? todayOnlineSec)}</span>
          </span>
          {!unsupported && (
            <span className="text-muted">
              记录 {filtered.length}
              {filtered.length !== records.length ? ` / ${records.length}` : ""} 条
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="ghost" disabled={loading} onClick={() => void load()} title="刷新上下线记录">
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} /> 刷新
          </Button>
          {!unsupported && records.some((r) => r.offlineAt !== null) && (
            <Button size="sm" variant="ghost" onClick={confirmClear.onClick} title="清空已结束的历史（保留当前在线会话）">
              <Trash2 className="h-3.5 w-3.5 text-muted" />
              <span className={confirmClear.arming ? "text-danger" : ""}>
                {confirmClear.arming ? "确认清空?" : "清空"}
              </span>
            </Button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-border bg-surface-2/40 p-2.5 text-xs">
        {loading && !history && !unsupported ? (
          <div className="flex h-full items-center justify-center text-muted">加载上下线记录…</div>
        ) : unsupported ? (
          <div className="space-y-2">
            <p className="rounded-lg bg-surface px-2.5 py-1.5 text-[11px] text-muted">
              当前连接的引擎暂未开启持久化上下线接口，已从当前日志提取近期进出服事件：
            </p>
            {fallbackEvents.length === 0 ? (
              <div className="py-8 text-center text-muted">暂无近期进退服日志</div>
            ) : (
              fallbackEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="flex items-center gap-2 rounded-lg bg-surface px-2.5 py-1.5 font-mono text-[11px]"
                >
                  <Badge tone={ev.kind === "online" ? "success" : "warning"}>
                    {ev.kind === "online" ? "上线" : "退出"}
                  </Badge>
                  <span className="shrink-0 text-muted">{ev.time}</span>
                  <span className="min-w-0 flex-1 truncate">{ev.text}</span>
                </div>
              ))
            )}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-full items-center justify-center text-muted">
            {filterTerms.length > 0 ? "没有匹配的上下线记录" : "暂无上下线记录（上线/掉线后会自动记入）"}
          </div>
        ) : (
          <div className="space-y-1.5">
            {filtered.map((rec) => {
              const origIdx = records.indexOf(rec);
              const older = origIdx >= 0 ? records[origIdx + 1] : undefined;
              const gapSec = computeOfflineGapSec(rec, older);
              const isOpen = rec.offlineAt === null;
              const durSec = isOpen
                ? Math.max(0, Math.floor((nowMs - rec.onlineAt) / 1000))
                : rec.durationSec;

              return (
                <div
                  key={rec.id}
                  className={cn(
                    "flex flex-col gap-1 rounded-lg border px-3 py-2",
                    isOpen ? "border-success/35 bg-success/5" : "border-border/70 bg-surface",
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {isOpen ? (
                        <Badge tone="success">在线中</Badge>
                      ) : (
                        <Badge tone={reasonTone(rec.reason)}>{sessionReasonLabel(rec.reason)}</Badge>
                      )}
                      <span className="font-mono text-[11px] text-fg">
                        {formatSessionTime(rec.onlineAt, nowMs)}
                        <span className="mx-1.5 text-muted">→</span>
                        {rec.offlineAt != null ? formatSessionTime(rec.offlineAt, nowMs) : "至今"}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 font-mono text-[11px]">
                      <span className={cn("font-medium", isOpen ? "text-success" : "text-fg")}>
                        在线 {fmtUptime(durSec)}
                      </span>
                    </div>
                  </div>
                  {(rec.detail || gapSec !== null || rec.host) && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
                      <span className="min-w-0 truncate">{rec.detail || rec.host || ""}</span>
                      {gapSec !== null && (
                        <span className="shrink-0 font-mono">距上次退出间隔 {fmtUptime(gapSec)}</span>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
