import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Trash2, Copy, ArrowDownToLine, MousePointerClick, Settings2, X } from "lucide-react";
import { useStore } from "@/store/useStore";
import { cmd } from "@/lib/engine";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import McText from "@/components/McText";
import { IconButton } from "@/components/ui/primitives";
import LogTabsSettings from "./LogTabsSettings";
import {
  activeLogTab, availableLogTabs, createLogFilter, EMPTY_LOG_PROFILE, keywordTerms,
  resolveLogProfile, saveLogTabs, validLogTabId, type LogTabsConfig,
} from "./logTabs";
import MonitorPanel from "./MonitorPanel";
import SessionLogPanel from "./SessionLogPanel";
import { mcPlain } from "@/lib/format";
import { applyRulePackLogView } from "@/lib/rulePackLogFilter";
import { serverFishingLogs } from '@/adapters';
import type { LogLine, ChatSegment, RulePackLogView } from "@mcbot/protocol";

// 模块级稳定空数组：避免 zustand v5 选择器返回新引用导致无限重渲染
const EMPTY_LOGS: LogLine[] = [];
type PackTab = { id: string; label: string; view: RulePackLogView };
const EMPTY_PACKS: PackTab[] = [];

function Console({ botId }: { botId: string }) {
  const logs = useStore((s) => s.logs[botId]) ?? EMPTY_LOGS;
  // 只订阅原始字段，避免每 2s 的 BOT_STATUS（uptime/pos/ping 变化）击穿 memo(Console) 导致整页重渲
  const botUsername = useStore((s) => s.bots.find((b) => b.id === botId)?.username ?? "");
  const host = useStore((s) => s.bots.find((b) => b.id === botId)?.host ?? "");
  const epoch = useStore((s) => s.bots.find((b) => b.id === botId)?.connEpoch);
  const connected = useStore((s) => s.conn.status === "online");
  const adapterId = useStore((s) => s.bots.find((b) => b.id === botId)?.serverAdapter?.id ?? "");
  const defaultLogFilter = useStore((s) => s.bots.find((b) => b.id === botId)?.serverAdapter?.defaultLogFilter ?? "");
  const activePackKey = useStore((s) =>
    (s.bots.find((b) => b.id === botId)?.activeRulePacks || []).map((p) => `${p.id}:${p.rev ?? ""}`).join(","),
  );
  const clearLog = useStore((s) => s.clearLog);
  const pushToast = useStore((s) => s.pushToast);
  const clickableChat = useStore((s) => s.clickableChat);
  const setClickableChat = useStore((s) => s.setClickableChat);
  const [filter, setFilter] = useState("");
  const [fishingDetail, setFishingDetail] = useState(false);
  const scope = useMemo(() => ({ botId, host, epoch, connected }), [botId, host, epoch, connected]);
  const [profile, setProfile] = useState({ scope, ...EMPTY_LOG_PROFILE });
  const { server, config, lastId } = profile.scope === scope ? profile : EMPTY_LOG_PROFILE;
  const [selected, setSelected] = useState("");
  const [editing, setEditing] = useState(false);
  const addressRequest = useRef(0);
  const [packState, setPackState] = useState({ scope, activePackKey, views: EMPTY_PACKS });
  const packViews = packState.scope === scope && packState.activePackKey === activePackKey ? packState.views : EMPTY_PACKS;

  async function resolveServer(openSettings = false) {
    const request = ++addressRequest.current;
    const next = await resolveLogProfile(botId, host, cmd.getBotConfig);
    if (request !== addressRequest.current) return;
    if (next.server !== server) {
      setProfile({ scope, ...next });
      if (server) setSelected("");
      setEditing(false);
    }
    if (openSettings) {
      if (next.server) setEditing(true);
      else pushToast("未能获取服务器地址和端口，请重试", "error");
    }
  }

  useEffect(() => {
    setSelected("");
    setEditing(false);
    if (connected) void resolveServer();
    return () => { addressRequest.current++; };
  }, [scope]);

  useEffect(() => {
    if (!scope.connected) return;
    let stale = false;
    (async () => {
      const r = await cmd.rulePack.active(scope.botId);
      if (stale) return;
      const items: PackTab[] = [];
      for (const p of r.ok && r.data ? r.data.packs : []) {
        for (const v of p.logViews || []) {
          items.push({ id: `pack:${p.id}:${v.id}`, label: v.label, view: v });
        }
      }
      setPackState({ scope, activePackKey, views: items });
    })();
    return () => {
      stale = true;
    };
  }, [scope, activePackKey]);

  const defaultFishing = defaultLogFilter === "fishing";
  const packs = useMemo(() => packViews.map(({ id, label }) => ({ id, label })), [packViews]);
  const tabs = useMemo(() => availableLogTabs(config, packs).filter((tab) => !tab.hidden), [config, packs]);
  const selectedId = validLogTabId(config.tabs, selected);
  const active = activeLogTab(tabs, selectedId || config.defaultId || lastId, defaultFishing);
  const level = active.id;
  const matchedPackView = packViews.find((view) => view.id === level);
  const activeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeButton.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [level, tabs]);

  useEffect(() => {
    if (selectedId && !config.defaultId) saveLogTabs(server, selectedId);
  }, [selectedId, config.defaultId, server]);

  function applyTabs(next: LogTabsConfig, reset: boolean) {
    const remembered = reset || next.defaultId ? "" : validLogTabId(next.tabs, selectedId || lastId);
    if (!saveLogTabs(server, next, remembered)) pushToast("本机存储不可用，分栏仅本次生效", "error");
    setProfile({ scope, server, config: next, lastId: remembered });
    setSelected("");
    setEditing(false);
  }

  const [autoScroll, setAutoScroll] = useState(true);
  const ref = useRef<HTMLDivElement>(null);

  // 过滤规则：去 §/& 色码后按纯文本匹配（=屏幕上看到的字）。
  // 空格分词=「且」(全部命中)；以 - 开头的词=「排除」。例：输入 `-金币猪` 滤掉刷怪刷屏，`暴击 -金币猪` 看非刷怪的暴击。
  // useMemo：500 条日志 × mcPlain 每次渲染重算不便宜，挂机日志页是全 UI 最热的列表。
  const needle = filter.trim().toLowerCase();
  const terms = useMemo(() => needle.split(/\s+/).filter(Boolean), [needle]);
  const search = useMemo(() => createLogFilter(terms), [terms]);
  const custom = useMemo(() => createLogFilter(keywordTerms(active.keywords ?? ""), "keywords"), [active.keywords]);
  const byLevel = useMemo(() => {
    if (matchedPackView) return applyRulePackLogView(logs, matchedPackView.view, botUsername);
    if (level === "fishing") {
      return serverFishingLogs(
        adapterId ? ({ username: botUsername, serverAdapter: { id: adapterId } } as any) : undefined,
        logs,
        fishingDetail,
      );
    }
    if (level === "chat" || level === "op") {
      return logs.filter((line) => (line.level === "chat" || line.level === "actionbar") === (level === "chat"));
    }
    if (level === "sessions") return EMPTY_LOGS;
    return custom(logs);
  }, [logs, level, custom, botUsername, adapterId, fishingDetail, matchedPackView]);
  const shown = useMemo(() => search(byLevel), [byLevel, search]);

  useEffect(() => {
    if (!autoScroll) return;
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [shown, autoScroll]);

  async function copy() {
    const ok = await copyText(shown.map((l) => `${l.time ?? ""} ${mcPlain(l.text)}`).join("\n"));
    pushToast(ok ? "日志已复制" : "复制失败", ok ? "success" : "error");
  }

  return (
    <div className="flex h-full min-w-0 flex-col">
      {/* 监听统计：紧凑面板，齿轮进配置弹窗（并入日志页，不再单独成栏） */}
      <MonitorPanel botId={botId} fishing={!!defaultFishing} />
      <div className="mb-2 flex shrink-0 flex-wrap items-center gap-2">
        <div className="flex min-w-0 max-w-full items-center gap-1">
          <div className="flex min-w-0 overflow-x-auto rounded-lg border border-border text-[11px]">
            {tabs.map((tab) => (
              <button type="button"
                key={tab.id}
                ref={level === tab.id ? activeButton : undefined}
                onClick={() => setSelected(tab.id)}
                aria-pressed={level === tab.id}
                title={tab.label}
                className={cn(
                  "min-h-9 max-w-48 shrink-0 truncate px-2 transition-colors sm:min-h-7",
                  tab.id.startsWith("pack:") && "border-l border-border/60",
                  level === tab.id ? "bg-accent/15 text-accent" : "text-muted hover:text-fg",
                )}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <IconButton
            title="日志分栏设置"
            aria-label="日志分栏设置"
            className="shrink-0"
            onClick={() => void resolveServer(true)}
          >
            <Settings2 size={16} />
          </IconButton>
        </div>
        {editing && server && <LogTabsSettings server={server} config={config} packs={packs} onClose={() => setEditing(false)} onSave={applyTabs} />}
        <div className="relative min-w-32 flex-1">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="过滤…  空格=且, -词=排除（如 -金币猪）"
            className="h-7 w-full rounded-lg border border-border bg-surface px-2 pr-20 text-xs outline-none focus:ring-2 focus:ring-accent/50"
          />
          <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-1">
            {terms.length > 0 && (
              <>
                {level !== "sessions" && (
                  <span className="font-mono text-[10px] text-muted">
                    {shown.length}/{byLevel.length}
                  </span>
                )}
                <button type="button"
                  onClick={() => setFilter("")}
                  className="rounded p-0.5 text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                  title="清除过滤"
                >
                  <X className="h-3 w-3" />
                </button>
              </>
            )}
          </div>
        </div>
        {level !== "sessions" && (
          <>
            <ToolBtn
              active={clickableChat}
              title={clickableChat ? "可点击聊天：开（点链接发指令/悬浮看物品）" : "可点击聊天：关（当普通文本，防误点）"}
              onClick={() => setClickableChat(!clickableChat)}
            >
              <MousePointerClick className="h-3.5 w-3.5" />
            </ToolBtn>
            <ToolBtn active={autoScroll} title="自动滚动" onClick={() => setAutoScroll((a) => !a)}>
              <ArrowDownToLine className="h-3.5 w-3.5" />
            </ToolBtn>
            <ToolBtn title="复制当前筛选结果" onClick={copy}>
              <Copy className="h-3.5 w-3.5" />
            </ToolBtn>
            <ToolBtn title="清空" onClick={() => clearLog(botId)}>
              <Trash2 className="h-3.5 w-3.5" />
            </ToolBtn>
          </>
        )}
      </div>
      {level === "fishing" && (
        <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-muted">
          <span>{fishingDetail ? "钓鱼详细过程" : "收获与异常 · 重复异常合并"} · {tabs.find((tab) => tab.id === "all")?.label ?? "在分栏设置中显示「全部」"}可看原始日志</span>
          <label className="flex shrink-0 cursor-pointer items-center gap-1">
            <input type="checkbox" checked={fishingDetail} onChange={(e) => setFishingDetail(e.target.checked)} className="accent-accent" />
            详细过程
          </label>
        </div>
      )}
      {level === "sessions" ? (
        <SessionLogPanel botId={botId} filterTerms={terms} logs={logs} />
      ) : (
        <div
          ref={ref}
          className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-border bg-surface-2/40 p-3 font-mono text-xs leading-relaxed"
        >
          {shown.length === 0 ? (
            <div className="flex h-full items-center justify-center text-muted">
              {filter ? "无匹配日志" : "暂无日志"}
            </div>
          ) : (
            shown.map((l, i) => (
              // 首选 seq（appendLog 赋的单调序号）：滑动窗口/过滤/切级别下都稳定且唯一——
              // 旧的「内容+下标」复合 key 在满 500 条滑窗后每条新日志都让全部 key 左移（500 行重建）。
              // 旧日志（无 seq，热重载残留）退回复合 key。
              <LogRow
                key={l.seq ?? `${l.time}-${l.text.slice(0, 24)}-${i}`}
                line={l}
                botId={botId}
                clickable={clickableChat}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
}

// 单行日志：memo——每来一条新日志只渲染新行，老的 499 行直接跳过
// （日志行对象在 store 滑窗里引用稳定；渣机挂机刷日志时这是日志页最大的持续开销）
const LogRow = memo(function LogRow({
  line,
  botId,
  clickable,
}: {
  line: LogLine;
  botId: string;
  clickable: boolean;
}) {
  return (
    <div
      // content-visibility:auto —— 滚出视口的日志行跳过渲染/布局（500 行长列表的持续开销大头）。
      // contain-intrinsic-size 给未渲染行一个占位高度，避免滚动条跳动。
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 20px" } as React.CSSProperties}
      className={cn(
        "whitespace-pre-wrap break-words",
        line.level === "error" && "text-danger",
        line.level === "warn" && "text-warning",
      )}
    >
      <span className="mr-2 select-none text-muted">{line.time}</span>
      {line.segments && line.segments.length > 0 && clickable ? (
        <SegmentLine segments={line.segments} botId={botId} />
      ) : (
        <McText text={line.text} />
      )}
    </div>
  );
});

// MC 颜色名 → CSS（JSON 聊天的 color 是 "red"/"gold" 或 "#RRGGBB"）
const MC_COLOR: Record<string, string> = {
  black: "#000000", dark_blue: "#5555FF", dark_green: "#00AA00", dark_aqua: "#00AAAA",
  dark_red: "#FF5555", dark_purple: "#AA00AA", gold: "#FFAA00", gray: "#AAAAAA",
  dark_gray: "#888888", blue: "#5555FF", green: "#55FF55", aqua: "#55FFFF",
  red: "#FF5555", light_purple: "#FF55FF", yellow: "#FFFF55", white: "#FFFFFF",
};
const colorOf = (c?: string) => (!c ? undefined : c.startsWith("#") ? c : MC_COLOR[c]);

/** 渲染可点击/可悬浮聊天：clickEvent → 点击执行命令/开链接/复制；hoverEvent → 悬浮提示。 */
function SegmentLine({ segments, botId }: { segments: ChatSegment[]; botId: string }) {
  const pushToast = useStore((s) => s.pushToast);
  async function fire(seg: ChatSegment) {
    const c = seg.click;
    if (!c) return;
    if (c.action === "run_command") {
      const r = await cmd.chat(botId, c.value);
      pushToast(r.ok ? `已执行：${c.value}` : r.error || "执行失败", r.ok ? "success" : "error");
    } else if (c.action === "suggest_command") {
      if (await copyText(c.value)) pushToast(`已复制命令：${c.value}（粘贴到聊天框发送）`, "info");
      else pushToast(c.value, "info");
    } else if (c.action === "open_url") {
      // 协议白名单：URL 来自服务器下发的聊天 JSON，恶意/被黑的服可塞 file:、自定义协议
      // （ms-msdt 之类），桌面 WebView2 里点击即触发外部协议调用。非 http(s) 改为复制。
      if (/^https?:\/\//i.test(c.value)) {
        try {
          window.open(c.value, "_blank", "noopener");
        } catch {
          /* ignore */
        }
      } else if (await copyText(c.value)) {
        pushToast(`链接协议不受信任，已复制而非打开：${c.value.slice(0, 60)}`, "info");
      }
    } else if (c.action === "copy_to_clipboard") {
      if (await copyText(c.value)) pushToast("已复制", "success");
    }
  }
  return (
    <>
      {segments.map((s, i) => {
        // 片段文字里可能内嵌 §/& 旧版颜色码（部分服务器把色码塞进 JSON 组件的 text）：
        // 交给 McText 渲染成颜色，避免「§e§4」原样显示。自带颜色（JSON color 或 §码）时不强加 accent。
        const hasOwnColor = !!s.color || /[§&]/.test(s.text);
        const baseStyle: React.CSSProperties = {
          color: hasOwnColor ? colorOf(s.color) : undefined,
          fontWeight: s.bold ? 700 : undefined,
          fontStyle: s.italic ? "italic" : undefined,
          textDecoration:
            [s.underlined && "underline", s.strikethrough && "line-through"].filter(Boolean).join(" ") || undefined,
        };
        const body = <McText text={s.text} />;
        if (s.click) {
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: 聊天分段无状态且随消息行整体重建，下标即身份
            <button key={i}
              type="button"
              onClick={() => fire(s)}
              title={s.hover || `点击：${s.click.value}`}
              className={cn(
                "cursor-pointer rounded px-0.5 font-medium underline decoration-dotted underline-offset-2 hover:bg-accent/15",
                !hasOwnColor && "text-accent",
              )}
              style={{ color: baseStyle.color, fontWeight: baseStyle.fontWeight, fontStyle: baseStyle.fontStyle }}
            >
              {body}
            </button>
          );
        }
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: 聊天分段无状态且随消息行整体重建，下标即身份
          <span key={i}
            title={s.hover || undefined}
            className={s.hover ? "cursor-help underline decoration-dotted decoration-muted underline-offset-2" : undefined}
            style={baseStyle}
          >
            {body}
          </span>
        );
      })}
    </>
  );
}

// memo：props 只有 botId；选中 bot 每 2s 的状态推送重渲 BotPanel 时不再连带整树重渲日志页
export default memo(Console);

function ToolBtn({
  active,
  title,
  onClick,
  children,
}: {
  active?: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button type="button"
      onClick={onClick}
      title={title}
      className={cn(
        "rounded-md p-2 transition active:scale-90",
        active ? "bg-accent/15 text-accent" : "text-muted hover:bg-surface-2 hover:text-fg",
      )}
    >
      {children}
    </button>
  );
}
