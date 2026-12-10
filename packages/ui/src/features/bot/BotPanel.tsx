import { useCallback, useEffect, useState, type FormEvent, type ReactNode, type KeyboardEvent } from "react";
import {
  RotateCw,
  Square,
  Trash2,
  Send,
  Bot as BotIcon,
  Pencil,
  History,
  SlidersHorizontal,
  Search,
  Boxes,
  ChevronUp,
  ChevronDown,
} from "lucide-react";
import { useStore } from "@/store/useStore";
import { Button, Input, Badge, StatusDot } from "@/components/ui/primitives";
import Modal from "@/components/ui/Modal";
import { cmd } from "@/lib/engine";
import { usePoll } from "@/lib/usePoll";
import { computeMetrics, loadCfg, saveCfg, defaultCfg, type HeaderCfg } from "@/lib/headerMetrics";
import HeaderMetricsConfig from "./HeaderMetricsConfig";
import AddBotDialog, { type EditInitial } from "./AddBotDialog";
import Console from "./Console";
import GuiWindow from "./GuiWindow";
import OverviewTab from "./OverviewTab";
import ModulesTab from "./ModulesTab";
import LiveTab from "./LiveTab";
import LocationsTab from "./LocationsTab";
import ScriptsTab from "./ScriptsTab";
import InventoryTab from "./InventoryTab";
import AiTab from "./AiTab";
import QuickCommands from "./QuickCommands";
import NearbyInteractModal, { type NearbyTab } from "./NearbyInteractModal";
import ErrorBoundary from "@/components/ErrorBoundary";
import { cn } from "@/lib/cn";

type Tab = "overview" | "live" | "modules" | "scripts" | "inventory" | "locations" | "ai" | "console";

const METRICS_COLLAPSED_KEY = "mcbot.headerMetrics.collapsed";
function loadMetricsCollapsed(): boolean {
  try {
    return localStorage.getItem(METRICS_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}
function saveMetricsCollapsed(v: boolean): void {
  try {
    localStorage.setItem(METRICS_COLLAPSED_KEY, v ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export default function BotPanel() {
  const bot = useStore((s) => s.bots.find((b) => b.id === s.selectedId));
  const pushToast = useStore((s) => s.pushToast);
  const chatHistory = useStore((s) => s.chatHistory);
  const pushCmd = useStore((s) => s.pushCmd);
  const [tab, setTab] = useState<Tab>("overview");
  const [chat, setChat] = useState("");
  const [histIdx, setHistIdx] = useState(-1);
  const [showHist, setShowHist] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [edit, setEdit] = useState<{ open: boolean; initial?: EditInitial }>({ open: false });
  const [metricsCfg, setMetricsCfg] = useState<HeaderCfg>(defaultCfg);
  const [metricsCfgOpen, setMetricsCfgOpen] = useState(false);
  const [metricsCollapsed, setMetricsCollapsed] = useState<boolean>(loadMetricsCollapsed);
  const [sbLines, setSbLines] = useState<string[]>([]);
  const [busy, setBusy] = useState<null | "reconnect" | "stop">(null);
  const viewerCloseOnTabSwitch = useStore((s) => s.viewerCloseOnTabSwitch);
  const [liveMountedBotId, setLiveMountedBotId] = useState<string | null>(null);
  const [nearbyModal, setNearbyModal] = useState<{ open: boolean; tab: NearbyTab }>({
    open: false,
    tab: "npc",
  });
  const openNearby = useCallback((targetTab: NearbyTab) => {
    setNearbyModal({ open: true, tab: targetTab });
  }, []);

  const toggleMetricsCollapsed = () => {
    setMetricsCollapsed((prev) => {
      const next = !prev;
      saveMetricsCollapsed(next);
      return next;
    });
  };

  // 顶栏指标配置按 host 加载；切换机器人立即清空旧计分板，防短暂串显上一个 bot 的金币/数字
  const host = bot?.host;
  const botId = bot?.id;
  useEffect(() => {
    if (host) setMetricsCfg(loadCfg(host));
  }, [host]);
  useEffect(() => {
    setSbLines([]);
    setNearbyModal((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, [botId]);
  useEffect(() => {
    if (!botId) {
      setLiveMountedBotId(null);
      return;
    }
    if (tab === "live") {
      setLiveMountedBotId(botId);
    } else if (viewerCloseOnTabSwitch) {
      setLiveMountedBotId(null);
    } else {
      setLiveMountedBotId((prev) => (prev && prev !== botId ? null : prev));
    }
  }, [botId, tab, viewerCloseOnTabSwitch]);
  // 计分板轮询：钉了指标或正在配置时才拉；内容未变时复用旧数组引用，避免整棵 BotPanel 每 3s 空重渲染
  usePoll(
    async (alive) => {
      const id = bot?.id;
      if (!id) return;
      const r = await cmd.moduleAction(id, "scoreboard", "get");
      if (!alive() || !r.ok || !r.data) return;
      const sb = r.data as { items?: { raw?: string; name?: string }[]; sidebar?: { raw?: string; name?: string }[] };
      const lines = (sb.items || sb.sidebar || []).map((it) => it.raw || it.name || "").filter(Boolean);
      setSbLines((prev) =>
        prev.length === lines.length && prev.every((v, i) => v === lines[i]) ? prev : lines,
      );
    },
    3000,
    {
      enabled: !!bot?.id && !!bot?.online && ((!metricsCollapsed && metricsCfg.pinned.length > 0) || metricsCfgOpen),
      deps: [bot?.id, bot?.online, metricsCollapsed, metricsCfg.pinned.length, metricsCfgOpen],
    },
  );

  if (!bot) {
    return (
      <div className="flex h-full flex-col items-center justify-center text-center text-muted">
        <BotIcon className="mb-3 h-10 w-10 opacity-40" />
        <p className="text-sm">从左侧选择一个机器人，或点击 + 添加</p>
      </div>
    );
  }

  const metricChips = computeMetrics(bot, sbLines, metricsCfg);
  const updateMetricsCfg = (c: HeaderCfg) => {
    setMetricsCfg(c);
    saveCfg(bot.host, c);
  };

  async function send(msg: string) {
    if (!msg.trim() || !bot) return;
    pushCmd(msg.trim());
    const r = await cmd.chat(bot.id, msg.trim());
    if (!r.ok) pushToast(r.error || "发送失败", "error");
  }
  async function sendChat(e: FormEvent) {
    e.preventDefault();
    const msg = chat.trim();
    setChat("");
    setHistIdx(-1);
    await send(msg);
  }
  function onChatKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowUp") {
      e.preventDefault();
      const i = Math.min(histIdx + 1, chatHistory.length - 1);
      if (i >= 0 && chatHistory[i] !== undefined) {
        setHistIdx(i);
        setChat(chatHistory[i]);
      }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      const i = histIdx - 1;
      setHistIdx(i);
      setChat(i < 0 ? "" : chatHistory[i] ?? "");
    }
  }

  async function openEdit() {
    if (!bot) return;
    const r = await cmd.getBotConfig(bot.id);
    if (!r.ok || !r.data) {
      // 拉不到完整配置就不开编辑框——拿骨架数据打开再保存会把端口/版本/密码占位覆盖掉
      pushToast(r.error || "获取机器人配置失败，请重试", "error");
      return;
    }
    setEdit({ open: true, initial: r.data as EditInitial });
  }

  // 重连/停止改为「点击即反馈」：立刻提示 + 按钮转圈禁用，等引擎确认，失败再红字提示。
  // （原来是 fire-and-forget，点了没任何反应，容易让人以为没生效而重复狂点）
  async function doReconnect() {
    if (!bot || busy) return;
    setBusy("reconnect");
    pushToast("已发送重连…", "info");
    const r = await cmd.reconnect(bot.id);
    if (!r.ok) pushToast(r.error || "重连失败", "error");
    setBusy(null);
  }
  async function doStop() {
    if (!bot || busy) return;
    setBusy("stop");
    pushToast("正在停止…", "info");
    const r = await cmd.stop(bot.id);
    if (!r.ok) pushToast(r.error || "停止失败", "error");
    setBusy(null);
  }

  return (
    <div className="flex h-full flex-col">
      {/* 状态头 */}
      <div className={cn("border-b border-border px-4 sm:px-5", metricsCollapsed ? "py-2.5" : "py-3.5")}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <StatusDot online={bot.online} />
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold">{bot.username}</h2>
                {bot.online ? (
                  <Badge tone="success">在线</Badge>
                ) : bot.reconnecting ? (
                  <Badge tone="warning">重连中</Badge>
                ) : (
                  <Badge tone="neutral">离线</Badge>
                )}
              </div>
              <div className="text-xs text-muted">{bot.note || bot.host}</div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" onClick={doReconnect} disabled={busy !== null}>
              <RotateCw className={cn("h-3.5 w-3.5", busy === "reconnect" && "animate-spin")} />
              {busy === "reconnect" ? "重连中…" : "重连"}
            </Button>
            <Button size="sm" variant="secondary" onClick={doStop} disabled={busy !== null}>
              <Square className="h-3.5 w-3.5" />
              {busy === "stop" ? "停止中…" : "停止"}
            </Button>
            <Button size="sm" variant="ghost" onClick={openEdit} title="编辑">
              <Pencil className="h-3.5 w-3.5" />
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmDel(true)} title="删除">
              <Trash2 className="h-3.5 w-3.5 text-danger" />
            </Button>
            {bot.online && (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => openNearby("npc")}
                  title="扫描附近 NPC / 生物（不关闭当前视角）"
                >
                  <Search className="h-3.5 w-3.5 text-emerald-500" />
                  <span>NPC</span>
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => openNearby("container")}
                  title="扫描附近容器 / 箱子（不关闭当前视角）"
                >
                  <Boxes className="h-3.5 w-3.5 text-amber-500" />
                  <span>箱子</span>
                </Button>
              </>
            )}
            {bot.online && (
              <Button
                size="sm"
                variant="ghost"
                onClick={toggleMetricsCollapsed}
                aria-expanded={!metricsCollapsed}
                title={metricsCollapsed ? "展开状态栏（生命/饱食/等级/坐标等）" : "收起状态栏"}
              >
                {metricsCollapsed ? (
                  <>
                    <ChevronDown className="h-3.5 w-3.5" />
                    <span className="text-xs text-muted">状态</span>
                  </>
                ) : (
                  <ChevronUp className="h-3.5 w-3.5 text-muted" />
                )}
              </Button>
            )}
          </div>
        </div>

        {bot.online && !metricsCollapsed && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {metricChips.map((chip) => {
              const Icon = chip.icon;
              return (
                <Metric
                  key={chip.key}
                  icon={<Icon className={cn("h-3.5 w-3.5", chip.iconClass)} />}
                  label={chip.label}
                  value={chip.value}
                />
              );
            })}
            <button type="button"
              onClick={() => setMetricsCfgOpen(true)}
              title="配置顶栏指标（从计分板提取金币/点卷等）"
              className="rounded-lg p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-fg"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {bot.fatalReason && (
          <div className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">
            已停止重连：{bot.fatalReason}
          </div>
        )}
      </div>

      {/* 标签栏 */}
      <div className="flex shrink-0 gap-1 overflow-x-auto overflow-y-hidden border-b border-border px-4 [&::-webkit-scrollbar]:hidden">
        <TabButton active={tab === "overview"} onClick={() => setTab("overview")}>概览</TabButton>
        <TabButton active={tab === "live"} onClick={() => setTab("live")}>交互</TabButton>
        <TabButton active={tab === "modules"} onClick={() => setTab("modules")}>模块</TabButton>
        <TabButton active={tab === "scripts"} onClick={() => setTab("scripts")}>脚本</TabButton>
        <TabButton active={tab === "inventory"} onClick={() => setTab("inventory")}>背包</TabButton>
        <TabButton active={tab === "locations"} onClick={() => setTab("locations")}>地点</TabButton>
        <TabButton active={tab === "ai"} onClick={() => setTab("ai")}>AI</TabButton>
        <TabButton active={tab === "console"} onClick={() => setTab("console")}>日志</TabButton>
      </div>

      {/* 服务器打开的窗口/GUI：脚本自动打开时展示为不挡屏提示条，人工打开时弹窗 */}
      <GuiWindow bot={bot} />

      {/* 内容。标签页级边界：单个 tab 渲染崩溃不连累其他 tab/聊天栏；key 含 tab 使切换标签自动重置错误态。
          key 必须同时含 bot.id：只按 tab 的话切换机器人不重挂载，各 tab 的本地状态（AI 目标草稿、
          JS 编辑器内容、感知数据、模块配置）会跨 bot 串号——A 的草稿显示在 B 名下、保存进 B。 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {(tab === "live" || (!viewerCloseOnTabSwitch && liveMountedBotId === bot.id)) && (
          <div className={tab === "live" ? undefined : "hidden"}>
            <ErrorBoundary key={`live:${bot.id}`} label="交互标签页">
              <LiveTab bot={bot} paused={tab !== "live"} onOpenNearby={openNearby} />
            </ErrorBoundary>
          </div>
        )}
        {tab !== "live" && (
          <ErrorBoundary key={`${tab}:${bot.id}`} label="当前标签页">
            {tab === "overview" && <OverviewTab bot={bot} />}
            {tab === "modules" && <ModulesTab bot={bot} />}
            {tab === "scripts" && <ScriptsTab bot={bot} />}
            {tab === "inventory" && <InventoryTab bot={bot} />}
            {tab === "locations" && <LocationsTab bot={bot} />}
            {tab === "ai" && <AiTab bot={bot} />}
            {tab === "console" && <Console botId={bot.id} />}
          </ErrorBoundary>
        )}
      </div>

      {/* 快捷指令条（按键/点按钮发指令，按服务器各存各的） */}
      <QuickCommands bot={bot} />

      {/* 聊天栏 */}
      <form onSubmit={sendChat} className="relative flex shrink-0 gap-2 border-t border-border p-3">
        {showHist && chatHistory.length > 0 && (
          <div className="absolute bottom-full left-3 mb-1 max-h-56 w-72 overflow-y-auto rounded-lg border border-border bg-surface py-1 shadow-lg">
            <div className="px-3 py-1 text-[10px] text-muted">最近命令（点击重发）</div>
            {chatHistory.map((c) => (
              // chatHistory 是去重 MRU 列表会重排，index key 会复用错位；命令字符串已唯一，用它当 key。
              <button
                key={c}
                type="button"
                onClick={() => {
                  setShowHist(false);
                  send(c);
                }}
                className="block w-full truncate px-3 py-1.5 text-left text-xs hover:bg-surface-2"
              >
                {c}
              </button>
            ))}
          </div>
        )}
        <Button
          type="button"
          variant="ghost"
          disabled={!bot.online || chatHistory.length === 0}
          onClick={() => setShowHist((v) => !v)}
          title="最近命令（输入框里按 ↑/↓ 也能翻历史）"
        >
          <History className="h-4 w-4" />
        </Button>
        <Input
          value={chat}
          onChange={(e) => {
            setChat(e.target.value);
            setHistIdx(-1);
          }}
          onKeyDown={onChatKey}
          placeholder={bot.online ? "发送聊天 / 命令（如 /home）· ↑ 翻历史" : "机器人离线"}
          disabled={!bot.online}
        />
        <Button type="submit" variant="primary" disabled={!bot.online || !chat.trim()} aria-label="发送">
          <Send className="h-4 w-4" />
        </Button>
      </form>

      {/* 删除确认 */}
      <Modal
        open={confirmDel}
        onClose={() => setConfirmDel(false)}
        title="删除机器人"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDel(false)}>取消</Button>
            <Button
              variant="danger"
              onClick={async () => {
                setConfirmDel(false);
                const r = await cmd.deleteBot(bot.id);
                if (!r.ok) pushToast(r.error || "删除失败", "error");
              }}
            >
              删除
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">
          确定删除机器人 <span className="font-medium text-fg">{bot.username}</span> 吗？此操作不可撤销。
        </p>
      </Modal>

      {/* 编辑机器人 */}
      <AddBotDialog open={edit.open} editId={bot.id} initial={edit.initial} onClose={() => setEdit({ open: false })} />

      {/* 顶栏指标配置（内置开关 + 从计分板勾选自定义数字，按服务器独立） */}
      <HeaderMetricsConfig
        open={metricsCfgOpen}
        onClose={() => setMetricsCfgOpen(false)}
        cfg={metricsCfg}
        onChange={updateMetricsCfg}
        scoreboardLines={sbLines}
      />

      {/* 右上角 / 3D 视角快捷唤起的附近 NPC 与容器选择窗 */}
      <NearbyInteractModal
        bot={bot}
        open={nearbyModal.open}
        initialTab={nearbyModal.tab}
        onClose={() => setNearbyModal((v) => ({ ...v, open: false }))}
      />
    </div>
  );
}

function Metric({ icon, label, value }: { icon: ReactNode; label: string; value: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5 rounded-lg bg-surface-2 px-2.5 py-1.5 text-xs">
      {icon}
      <span className="text-muted">{label}</span>
      <span className="font-medium">{value}</span>
    </div>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button"
      onClick={onClick}
      className={cn(
        "relative shrink-0 px-3 py-2.5 text-sm font-medium transition-colors",
        active ? "text-fg" : "text-muted hover:text-fg",
      )}
    >
      {children}
      {active && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-accent" />}
    </button>
  );
}
