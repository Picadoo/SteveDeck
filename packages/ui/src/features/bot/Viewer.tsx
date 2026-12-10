import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  User,
  Users,
  Send,
  Heart,
  Drumstick,
  MapPin,
  Gamepad2,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  RotateCw,
  Maximize2,
  Play,
  ChevronDown,
  RefreshCw,
  ListChecks,
  Navigation,
  Trash2,
  ScrollText,
  Square,
  Sparkles,
  Hand,
  Swords,
  Tag,
  Compass,
  SlidersHorizontal,
  Search,
  Boxes,
  Lock,
  Unlock,
  X,
} from "lucide-react";
import { Button, Input } from "@/components/ui/primitives";
import { getOpenModalCount } from "@/components/ui/Modal";
import Joystick, { HoldButton } from "@/components/Joystick";
import { cmd } from "@/lib/engine";
import { useStore } from "@/store/useStore";
import { useConfirmClick } from "@/lib/useConfirmClick";
import { healthPct } from "@/lib/format";
import { MODULES } from "./moduleDefs";
import ChatOverlay from "./ChatOverlay";
import {
  detectViewerOverlayPreset,
  loadViewerOverlayConfig,
  saveViewerOverlayConfig,
  VIEWER_OVERLAY_PRESETS,
  type ViewerChatSize,
  type ViewerOverlayConfig,
  type ViewerOverlayPresetId,
} from "./viewerOverlayConfig";
import { cn } from "@/lib/cn";
import type { BotSummary, ScriptSummary } from "@mcbot/protocol";
import type { ViewerPickResult, ViewerSelectedEntitySync } from "@/features/viewer/LightViewerCanvas";
import type { NearbyTab } from "./NearbyInteractModal";

function entityKindLabel(kind: number): string {
  switch (kind) {
    case 0:
      return "玩家 / NPC";
    case 1:
      return "敌对生物";
    case 2:
      return "友好生物";
    case 3:
      return "掉落物";
    default:
      return "实体";
  }
}

// 按需懒加载自研 WebGL1 轻量渲染器（零 Three.js、零 iframe；未开视角时主包 0 增量）
const LightViewerCanvas = lazy(() => import("@/features/viewer/LightViewerCanvas"));

// 踩点列表：按 bot 存 localStorage（跨弹出/收起/刷新保留），上限 50 个
type Mark = { x: number; y: number; z: number; at: number };
const marksKey = (botId: string) => `mcbot.waypoints.${botId}`;
function loadMarks(botId: string): Mark[] {
  try {
    const v = JSON.parse(localStorage.getItem(marksKey(botId)) || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function saveMarks(botId: string, m: Mark[]): void {
  try {
    localStorage.setItem(marksKey(botId), JSON.stringify(m.slice(-50)));
  } catch {
    /* ignore */
  }
}

/**
 * 机器人实时视角（自研单端口极轻量 WebGL1，可内嵌可弹出放大）。看 / 控 / 走三件事彻底分离：
 *  - 第三人称＝自由看：原生指针拖拽旋转相机、滚轮/双指缩放，不改动机器人朝向。
 *  - 第一人称＝转视线：镜头=机器人眼睛，拖动=转机器人 yaw/pitch（纯前端瞬切，0 流量 0 重载）。
 *  - 走动：摇杆 / 跳 / 左右转（control.set / control.turn），与看/转解耦。
 *  - 单端口二进制压缩区块流：直接复用主引擎端口，无需 8800-8803 端口池。
 */
const DIST_KEY = "mcbot.viewer.dist";
const FLAT_KEY = "mcbot.viewer.flat";
const NAMES_KEY = "mcbot.viewer.names";
const HUD_COLLAPSED_KEY = "mcbot.viewer.hudCollapsed";
const DIST_OPTIONS = [
  { v: 2, label: "近" },
  { v: 3, label: "标准" },
  { v: 5, label: "远" },
  { v: 7, label: "超远" },
] as const;

function loadDist(): number {
  try {
    const n = Number(localStorage.getItem(DIST_KEY));
    if (DIST_OPTIONS.some((o) => o.v === n)) return n;
  } catch {
    /* ignore */
  }
  return 3;
}

function loadFlat(): boolean {
  try {
    return localStorage.getItem(FLAT_KEY) === "1";
  } catch {
    return false;
  }
}

function loadShowNames(): boolean {
  try {
    return localStorage.getItem(NAMES_KEY) !== "0";
  } catch {
    return true;
  }
}

function loadHudCollapsed(): boolean {
  try {
    return localStorage.getItem(HUD_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

/** 独立订阅 store 的画面左上 HUD（绕过 LiveTab memo，实时更新坐标/血量/饱食，且不触发 WebGL Canvas 重渲）。 */
function ViewerHud({
  botId,
  fallbackBot,
  trafficKb,
  collapsed,
  onToggle,
}: {
  botId: string;
  fallbackBot: BotSummary;
  trafficKb: number;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const liveBot = useStore((s) => s.bots.find((b) => b.id === botId)) ?? fallbackBot;
  const pos = liveBot.pos;
  if (!pos) return null;
  const pct = healthPct(liveBot);

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onToggle}
        title="展开坐标与状态"
        aria-expanded={false}
        className="pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-md bg-black/55 px-1.5 py-1 text-[10px] text-white shadow transition-colors hover:bg-black/75"
      >
        <MapPin className="h-3 w-3 text-emerald-400" />
        <ChevronRight className="h-3 w-3 text-white/70" />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onToggle}
      title="点击收起坐标与状态"
      aria-expanded={true}
      className="pointer-events-auto flex min-w-0 max-w-[44%] shrink-0 items-center gap-1.5 truncate rounded-md bg-black/55 px-1.5 py-0.5 font-mono text-[10px] text-white shadow transition-colors hover:bg-black/75 sm:max-w-[52%] sm:gap-2 sm:px-2 sm:py-1 sm:text-[11px]"
    >
      <span className="flex min-w-0 items-center gap-0.5 truncate sm:gap-1">
        <MapPin className="h-3 w-3 shrink-0 text-emerald-400" />
        <span className="truncate">
          {pos.x},{pos.y},{pos.z}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-0.5 sm:gap-1">
        <Heart className="h-3 w-3 text-rose-400" />
        {pct ?? "-"}%
      </span>
      <span className="flex shrink-0 items-center gap-0.5 sm:gap-1">
        <Drumstick className="h-3 w-3 text-amber-400" />
        {liveBot.food ?? "-"}
      </span>
      {trafficKb > 0 && (
        <span className="hidden shrink-0 text-[10px] text-white/75 sm:inline">
          {trafficKb >= 1024 ? `${(trafficKb / 1024).toFixed(2)} MB` : `${trafficKb} KB`}
        </span>
      )}
      <ChevronLeft className="h-3 w-3 shrink-0 text-white/60" />
    </button>
  );
}

/** 独立订阅 store 的模块开关条（LiveTab 按 [id, online] 记忆，此处可实时响应开关高亮变化）。 */
function ViewerModsBar({ botId, fallbackBot }: { botId: string; fallbackBot: BotSummary }) {
  const liveBot = useStore((s) => s.bots.find((b) => b.id === botId)) ?? fallbackBot;
  const pushToast = useStore((s) => s.pushToast);
  return (
    <div className="flex flex-wrap gap-1.5">
      {MODULES.map((def) => {
        const Icon = def.icon;
        const active = !!liveBot.modules[def.activeFlag];
        return (
          <button
            key={def.key}
            type="button"
            disabled={!liveBot.online}
            onClick={() =>
              cmd.toggleModule(liveBot.id, def.key, !active).then((r) => {
                if (!r.ok) pushToast(r.error || "操作失败", "error");
              })
            }
            className={cn(
              "flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-medium transition-colors disabled:opacity-40",
              active
                ? "border-accent/40 bg-accent/15 text-accent"
                : "border-border bg-surface-2/50 text-muted hover:text-fg",
            )}
          >
            <Icon className="h-3.5 w-3.5" />
            {def.name}
          </button>
        );
      })}
    </div>
  );
}

const OVERLAY_PRESET_LABELS: ReadonlyArray<{ id: ViewerOverlayPresetId; label: string }> = [
  { id: "clean", label: "纯净" },
  { id: "compact", label: "精简" },
  { id: "full", label: "完整" },
];
const OVERLAY_LINE_OPTIONS = [1, 2, 3, 4, 6] as const;
const OVERLAY_SEC_OPTIONS = [2, 4, 6, 8] as const;
const OVERLAY_WIDTH_OPTIONS = [45, 60, 75, 85] as const;
const OVERLAY_SIZE_OPTIONS: ReadonlyArray<{ value: ViewerChatSize; label: string }> = [
  { value: "xs", label: "极小" },
  { value: "sm", label: "标准" },
  { value: "md", label: "偏大" },
];

function chipCls(active: boolean): string {
  return cn(
    "rounded border px-1.5 py-0.5 text-[11px] transition-colors",
    active
      ? "border-accent/50 bg-accent/15 font-medium text-accent"
      : "border-border bg-surface text-muted hover:text-fg",
  );
}

function ViewerOverlayConfigPanel({
  cfg,
  onChange,
}: {
  cfg: ViewerOverlayConfig;
  onChange: (patch: Partial<ViewerOverlayConfig> | ViewerOverlayConfig) => void;
}) {
  const closeOnSwitch = useStore((s) => s.viewerCloseOnTabSwitch);
  const setCloseOnSwitch = useStore((s) => s.setViewerCloseOnTabSwitch);
  const activePreset = detectViewerOverlayPreset(cfg);
  return (
    <div className="space-y-2 rounded-lg border border-border bg-surface-2/40 p-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-muted">预设</span>
        {OVERLAY_PRESET_LABELS.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => onChange(VIEWER_OVERLAY_PRESETS[p.id])}
            className={chipCls(activePreset === p.id)}
          >
            {p.label}
          </button>
        ))}
        <span className="mx-0.5 h-3.5 w-px bg-border" />
        <button
          type="button"
          onClick={() => onChange({ chatEnabled: !cfg.chatEnabled })}
          className={chipCls(cfg.chatEnabled)}
        >
          消息浮窗
        </button>
        <button type="button" onClick={() => onChange({ showHud: !cfg.showHud })} className={chipCls(cfg.showHud)}>
          左上状态栏
        </button>
        <button
          type="button"
          onClick={() => onChange({ showTargetBar: !cfg.showTargetBar })}
          className={chipCls(cfg.showTargetBar)}
        >
          点选浮窗
        </button>
        <span className="mx-0.5 h-3.5 w-px bg-border" />
        <button
          type="button"
          onClick={() => setCloseOnSwitch(!closeOnSwitch)}
          className={chipCls(closeOnSwitch)}
          title="开启：切换其他标签页时彻底关闭 3D 视角释放资源；关闭（默认）：仅暂停画面与流，切回秒开"
        >
          切界面关闭 3D
        </button>
      </div>

      {cfg.chatEnabled && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <div className="flex items-center gap-1">
            <span className="text-[11px] text-muted">来源</span>
            <button
              type="button"
              onClick={() => onChange({ chatChannels: { ...cfg.chatChannels, chat: !cfg.chatChannels.chat } })}
              className={chipCls(cfg.chatChannels.chat)}
            >
              聊天
            </button>
            <button
              type="button"
              onClick={() =>
                onChange({ chatChannels: { ...cfg.chatChannels, actionbar: !cfg.chatChannels.actionbar } })
              }
              className={chipCls(cfg.chatChannels.actionbar)}
            >
              动作栏
            </button>
            <button
              type="button"
              onClick={() => onChange({ chatChannels: { ...cfg.chatChannels, error: !cfg.chatChannels.error } })}
              className={chipCls(cfg.chatChannels.error)}
            >
              报错
            </button>
          </div>
          <div className="flex items-center gap-1">
            <span className="text-[11px] text-muted">条数</span>
            {OVERLAY_LINE_OPTIONS.map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => onChange({ chatMaxLines: n })}
                className={chipCls(cfg.chatMaxLines === n)}
              >
                {n}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <span className="text-[11px] text-muted">停留</span>
            {OVERLAY_SEC_OPTIONS.map((sec) => (
              <button
                key={sec}
                type="button"
                onClick={() => onChange({ chatDurationSec: sec })}
                className={chipCls(cfg.chatDurationSec === sec)}
              >
                {sec}s
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <span className="text-[11px] text-muted">宽度</span>
            {OVERLAY_WIDTH_OPTIONS.map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => onChange({ chatMaxWidthPct: w })}
                className={chipCls(cfg.chatMaxWidthPct === w)}
              >
                {w}%
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <span className="text-[11px] text-muted">字号</span>
            {OVERLAY_SIZE_OPTIONS.map((sz) => (
              <button
                key={sz.value}
                type="button"
                onClick={() => onChange({ chatSize: sz.value })}
                className={chipCls(cfg.chatSize === sz.value)}
              >
                {sz.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <p className="text-[10px] leading-relaxed text-muted">
        默认「精简」仅保留最近 2 条消息（4 秒淡出、占宽 60%、不显示高频动作栏）；「切界面关闭 3D」关闭时会保持热挂载并暂停流推送，切回秒开（设置均保存在本地）。
      </p>
    </div>
  );
}

export default function Viewer({
  bot,
  popout = false,
  autoStart = false,
  paused = false,
  frameClass = "h-[clamp(260px,46vh,560px)]",
  onPopout,
  onOpenNearby,
  onWalkChange,
}: {
  bot: BotSummary;
  popout?: boolean;
  autoStart?: boolean;
  paused?: boolean;
  frameClass?: string;
  onPopout?: () => void;
  onOpenNearby?: (tab: NearbyTab) => void;
  onWalkChange?: (walking: boolean) => void;
}) {
  const connUrl = useStore((s) => s.conn.url);
  const connToken = useStore((s) => s.conn.token);
  const pushToast = useStore((s) => s.pushToast);
  const pushCmd = useStore((s) => s.pushCmd);

  const [started, setStarted] = useState(autoStart);
  const [reloadKey, setReloadKey] = useState(0);
  const [firstPerson, setFirstPerson] = useState(false);
  const [viewDist, setViewDist] = useState<number>(loadDist);
  const [flatColor, setFlatColor] = useState<boolean>(loadFlat);
  const [showNames, setShowNames] = useState<boolean>(loadShowNames);
  const [hudCollapsed, setHudCollapsed] = useState<boolean>(loadHudCollapsed);
  const [resetOrbitSeq, setResetOrbitSeq] = useState(0);
  const [trafficKb, setTrafficKb] = useState<number>(0);

  const liveScript = useStore((s) => s.bots.find((b) => b.id === bot.id)?.modules.script) ?? bot.modules.script;
  const liveConnEpoch = useStore((s) => s.bots.find((b) => b.id === bot.id)?.connEpoch) ?? bot.connEpoch ?? 0;

  const [walk, setWalk] = useState(false); // 操控模式：显示摇杆
  const [lockCamera, setLockCamera] = useState(false); // 锁定镜头旋转，方便手机竖向滑屏翻页
  const [showMods, setShowMods] = useState(false); // 模块快速开关折叠
  const [overlayCfg, setOverlayCfg] = useState<ViewerOverlayConfig>(loadViewerOverlayConfig);
  const [showOverlayCfg, setShowOverlayCfg] = useState(false);
  const [showHelp, setShowHelp] = useState(false); // 操作说明默认收起

  const updateOverlayCfg = (patch: Partial<ViewerOverlayConfig> | ViewerOverlayConfig) => {
    setOverlayCfg((prev) => {
      const next: ViewerOverlayConfig = {
        ...prev,
        ...patch,
        chatChannels: patch.chatChannels ? { ...patch.chatChannels } : prev.chatChannels,
      };
      saveViewerOverlayConfig(next);
      return next;
    });
  };
  const [cmdText, setCmdText] = useState("");
  // 踩点列表 + 脚本快捷条
  const [marks, setMarks] = useState<Mark[]>(() => loadMarks(bot.id));
  const [showMarks, setShowMarks] = useState(false);
  const [showScripts, setShowScripts] = useState(false);
  const [scriptList, setScriptList] = useState<ScriptSummary[]>([]);
  const [selectedTarget, setSelectedTarget] = useState<ViewerPickResult | null>(null);
  const [interacting, setInteracting] = useState(false);
  const [pickCenterReq, setPickCenterReq] = useState<{ seq: number; mode: "select" | "quickUse" } | null>(null);

  useEffect(() => {
    setMarks(loadMarks(bot.id));
    setTrafficKb(0);
    setSelectedTarget(null);
  }, [bot.id]);

  useEffect(() => {
    if (!bot.online) setSelectedTarget(null);
  }, [bot.online]);

  useEffect(() => {
    if (!showScripts) return;
    let alive = true;
    cmd.script.list(bot.id).then((r) => {
      if (alive && r.ok && Array.isArray(r.data)) {
        setScriptList(r.data.filter((s) => !s.server || s.server === bot.host));
      }
    });
    return () => {
      alive = false;
    };
  }, [showScripts, bot.id, bot.host, liveScript]);

  const lastStates = useRef("");
  const manualHeldRef = useRef(false);
  const activeDragPointersRef = useRef<Set<number>>(new Set());
  const dragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const dragTapRef = useRef<{ pointerId: number; x: number; y: number; at: number; moved: boolean } | null>(null);
  const pickSeqRef = useRef(0);
  const turnAcc = useRef({ dx: 0, dy: 0, raf: 0 });
  const flushTurn = () => {
    turnAcc.current.raf = 0;
    const { dx, dy } = turnAcc.current;
    if (dx === 0 && dy === 0) return;
    turnAcc.current.dx = 0;
    turnAcc.current.dy = 0;
    cmd.control.turn(bot.id, dx * 0.012, dy * 0.012);
  };
  const stopDrag = useCallback((flush = false) => {
    if (flush) {
      if (turnAcc.current.raf) {
        cancelAnimationFrame(turnAcc.current.raf);
        turnAcc.current.raf = 0;
      }
      const { dx, dy } = turnAcc.current;
      if (dx !== 0 || dy !== 0) {
        turnAcc.current.dx = 0;
        turnAcc.current.dy = 0;
        cmd.control.turn(bot.id, dx * 0.012, dy * 0.012);
      }
    } else if (turnAcc.current.raf) {
      cancelAnimationFrame(turnAcc.current.raf);
    }
    dragRef.current = null;
    dragTapRef.current = null;
    turnAcc.current = { dx: 0, dy: 0, raf: 0 };
  }, [bot.id]);
  const closeViewer = useCallback(() => {
    if (manualHeldRef.current) {
      manualHeldRef.current = false;
      lastStates.current = "";
      cmd.control.set(bot.id, { forward: false, back: false, left: false, right: false, jump: false, sprint: false });
    }
    activeDragPointersRef.current.clear();
    stopDrag(false);
    setWalk(false);
    setSelectedTarget(null);
    setTrafficKb(0);
    setShowOverlayCfg(false);
    setStarted(false);
  }, [bot.id, stopDrag]);
  useEffect(() => {
    if (lockCamera) {
      activeDragPointersRef.current.clear();
      stopDrag(false);
    }
  }, [lockCamera, stopDrag]);
  useEffect(
    () => () => {
      if (turnAcc.current.raf) cancelAnimationFrame(turnAcc.current.raf);
    },
    [],
  );

  // 向 LiveTab 同步走动操控状态，避免 Viewer 与 SimKeys 两套键盘监听同时冲突
  useEffect(() => {
    onWalkChange?.(walk);
    return () => {
      onWalkChange?.(false);
    };
  }, [walk, onWalkChange]);

  // 仅当本 Viewer 确实发送过手动按键时，在卸载时释放手动移动键（绝不无条件 stop 打断自动寻路/脚本）
  useEffect(() => {
    return () => {
      if (manualHeldRef.current) {
        manualHeldRef.current = false;
        cmd.control.set(bot.id, { forward: false, back: false, left: false, right: false, jump: false, sprint: false });
      }
    };
  }, [bot.id]);

  // 桌面键盘操控：操控模式下 WASD=移动 / 空格=跳 / Shift=疾跑
  useEffect(() => {
    if (!started || !walk || paused) return;
    const MAP: Record<string, string> = {
      w: "forward",
      s: "back",
      a: "left",
      d: "right",
      " ": "jump",
      shift: "sprint",
    };
    const held = new Set<string>();
    const maxAllowedModals = popout ? 1 : 0;
    const typing = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    };
    const releaseAll = () => {
      if (!held.size) return;
      held.clear();
      manualHeldRef.current = false;
      cmd.control.set(bot.id, { forward: false, back: false, left: false, right: false, jump: false, sprint: false });
    };
    const down = (e: KeyboardEvent) => {
      if (getOpenModalCount() > maxAllowedModals || typing(e)) return;
      const st = MAP[e.key.toLowerCase()];
      if (!st || held.has(st)) return;
      held.add(st);
      manualHeldRef.current = true;
      e.preventDefault();
      cmd.control.set(bot.id, { [st]: true });
    };
    const up = (e: KeyboardEvent) => {
      const st = MAP[e.key.toLowerCase()];
      if (!st || !held.has(st)) return;
      held.delete(st);
      if (held.size === 0) manualHeldRef.current = false;
      cmd.control.set(bot.id, { [st]: false });
    };
    const onModalOpen = () => {
      if (getOpenModalCount() > maxAllowedModals) releaseAll();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", releaseAll);
    window.addEventListener("stevedeck:modal-open", onModalOpen);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", releaseAll);
      window.removeEventListener("stevedeck:modal-open", onModalOpen);
      releaseAll();
    };
  }, [started, walk, paused, popout, bot.id]);

  // camera-relative 操控：第三人称相机水平朝向 → 操控模式下让机器人面朝相机方向
  const walkRef = useRef(walk);
  walkRef.current = walk;
  const lastCamRef = useRef({ yaw: Number.NaN, at: 0 });
  const handleCamYaw = useCallback(
    (yaw: number) => {
      if (!walkRef.current || !Number.isFinite(yaw)) return;
      const nowMs = Date.now();
      const prev = lastCamRef.current;
      if (Number.isFinite(prev.yaw) && Math.abs(yaw - prev.yaw) < 0.03 && nowMs - prev.at < 200) return;
      if (nowMs - prev.at < 60) return;
      prev.yaw = yaw;
      prev.at = nowMs;
      cmd.control.face(bot.id, yaw);
    },
    [bot.id],
  );

  function onVector(v: { x: number; y: number }) {
    const dead = 0.28;
    const mag = Math.hypot(v.x, v.y);
    const states = {
      forward: v.y < -dead,
      back: v.y > dead,
      left: v.x < -dead,
      right: v.x > dead,
      sprint: mag > 0.85,
    };
    const key = JSON.stringify(states);
    if (key !== lastStates.current) {
      lastStates.current = key;
      manualHeldRef.current = states.forward || states.back || states.left || states.right;
      cmd.control.set(bot.id, states);
    }
  }

  async function send() {
    const m = cmdText.trim();
    if (!m) return;
    setCmdText("");
    pushCmd(m);
    const r = await cmd.chat(bot.id, m);
    if (!r.ok) pushToast(r.error || "发送失败", "error");
  }

  function toggleWalk() {
    const next = !walk;
    setWalk(next);
    if (!next && manualHeldRef.current) {
      manualHeldRef.current = false;
      lastStates.current = "";
      cmd.control.set(bot.id, { forward: false, back: false, left: false, right: false, jump: false, sprint: false });
    }
  }

  function toggleFlatColor() {
    const next = !flatColor;
    setFlatColor(next);
    try {
      localStorage.setItem(FLAT_KEY, next ? "1" : "0");
    } catch {
      /* ignore */
    }
  }

  function toggleShowNames() {
    setShowNames((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(NAMES_KEY, next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  }

  function toggleHudCollapsed() {
    setHudCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(HUD_COLLAPSED_KEY, next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  }

  const handleSelectedEntitySync = useCallback((ev: ViewerSelectedEntitySync) => {
    setSelectedTarget((prev) => {
      if (prev?.type !== "entity" || prev.id !== ev.id) return prev;
      if (ev.type === "removed") return null;
      return { ...prev, name: ev.name, kind: ev.kind, x: ev.x, y: ev.y, z: ev.z, dist: ev.dist };
    });
  }, []);

  async function interactEntityTarget(t: Extract<ViewerPickResult, { type: "entity" }>) {
    if (interacting) return;
    const label = t.name || entityKindLabel(t.kind);
    setInteracting(true);
    pushToast(t.dist <= 3.6 ? `正在右键「${label}」…` : `正在走近并右键「${label}」…`, "info");
    try {
      const r = await cmd.moduleAction(bot.id, "npc", "interact", { id: t.id }, 20000);
      if (!r.ok) pushToast(r.error || "交互失败", "error");
    } finally {
      setInteracting(false);
    }
  }

  async function attackEntityTarget(t: Extract<ViewerPickResult, { type: "entity" }>) {
    if (interacting) return;
    setInteracting(true);
    try {
      const r = await cmd.moduleAction(bot.id, "entity", "attack", { id: t.id });
      if (!r.ok) pushToast(r.error || "攻击失败", "error");
    } finally {
      setInteracting(false);
    }
  }

  async function interactBlockTarget(t: Extract<ViewerPickResult, { type: "block" }>) {
    if (interacting) return;
    setInteracting(true);
    pushToast(
      t.dist <= 4.2 ? `正在右键方块 (${t.x}, ${t.y}, ${t.z})…` : `正在走近并右键方块 (${t.x}, ${t.y}, ${t.z})…`,
      "info",
    );
    try {
      const r = await cmd.moduleAction(bot.id, "block", "interact", { x: t.x, y: t.y, z: t.z }, 16000);
      if (!r.ok) pushToast(r.error || "操作方块失败", "error");
    } finally {
      setInteracting(false);
    }
  }

  async function gotoCoord(x: number, y: number, z: number) {
    const gx = Math.round(x);
    const gy = Math.round(y);
    const gz = Math.round(z);
    const r = await cmd.moduleAction(bot.id, "move", "goto", { x: gx, y: gy, z: gz });
    pushToast(r.ok ? `正在前往 ${gx}, ${gy}, ${gz}…` : r.error || "寻路失败", r.ok ? "success" : "error");
  }

  function addMarkPoint(x: number, y: number, z: number, note?: string) {
    const next = [...marks, { x, y, z, at: Date.now() }];
    setMarks(next);
    saveMarks(bot.id, next);
    setShowMarks(true);
    pushToast(`已踩点 #${next.length} → ${x}, ${y}, ${z}${note ? `（${note}）` : ""}`, "success");
  }

  async function markHere() {
    const r = await cmd.moduleAction<{ x: number; y: number; z: number; recorded: boolean }>(
      bot.id,
      "recording",
      "mark",
    );
    if (!r.ok || !r.data) {
      pushToast(r.error || "获取位置失败", "error");
      return;
    }
    const { x, y, z, recorded } = r.data;
    addMarkPoint(x, y, z, recorded ? "已加入录制" : undefined);
  }

  const handlePick = (target: ViewerPickResult | null, mode: "select" | "quickUse") => {
    if (mode === "quickUse") {
      if (!target) {
        if (firstPerson) {
          void cmd.control.tap(bot.id, "use");
        } else {
          setSelectedTarget(null);
        }
        return;
      }
      setSelectedTarget(target);
      if (target.type === "entity") {
        void interactEntityTarget(target);
      } else {
        void interactBlockTarget(target);
      }
      return;
    }
    setSelectedTarget(target);
  };

  function removeMark(at: number) {
    const next = marks.filter((m) => m.at !== at);
    setMarks(next);
    saveMarks(bot.id, next);
  }

  const clearMarks = useConfirmClick(() => {
    setMarks([]);
    saveMarks(bot.id, []);
  }, 2500, bot.id);

  async function exportRoute() {
    if (!marks.length) return;
    const name = `路线 ${new Date().toLocaleTimeString().slice(0, 5)}（${marks.length}点）`;
    const r = await cmd.script.save({
      name,
      server: bot.host,
      category: "路线",
      trigger: { type: "manual" },
      steps: marks.map((m) => ({ do: "goto", x: m.x, y: m.y, z: m.z })),
    } as never);
    pushToast(r.ok ? `已导出「${name}」到脚本库` : r.error || "导出失败", r.ok ? "success" : "error");
  }

  const dragTurn = firstPerson;

  if (!started) {
    return (
      <div
        className={cn(
          "flex w-full flex-col items-center justify-center gap-2 rounded-lg border border-border bg-surface-2/40 text-muted",
          frameClass,
        )}
      >
        <Button variant="secondary" disabled={!bot.online} onClick={() => setStarted(true)}>
          <Play className="h-4 w-4" /> 开启实时画面
        </Button>
        <p className="px-6 text-center text-[11px] leading-relaxed">
          极致轻量自研 3D 视角（单端口二进制压缩流，低带宽秒开）
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div
        className={cn(
          "relative w-full overflow-hidden rounded-lg border border-border bg-[#94c7f5]",
          frameClass,
        )}
      >
          {bot.online ? (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center gap-2 bg-surface-2/80 text-sm text-muted">
                  <RefreshCw className="h-4 w-4 animate-spin" />
                  加载 3D 渲染器…
                </div>
              }
            >
              <LightViewerCanvas
                connUrl={connUrl}
                token={connToken}
                botId={bot.id}
                connEpoch={liveConnEpoch}
                firstPerson={firstPerson}
                viewDist={viewDist}
                flatColor={flatColor}
                showNameplates={showNames}
                paused={paused}
                lockCamera={lockCamera}
                resetOrbitSeq={resetOrbitSeq}
                reloadKey={reloadKey}
                selectedTarget={
                  selectedTarget
                    ? selectedTarget.type === "entity"
                      ? { type: "entity", id: selectedTarget.id }
                      : { type: "block", x: selectedTarget.x, y: selectedTarget.y, z: selectedTarget.z }
                    : null
                }
                pickCenterReq={pickCenterReq}
                onPick={handlePick}
                onSelectedEntitySync={handleSelectedEntitySync}
                onCamYaw={handleCamYaw}
                onTrafficKb={setTrafficKb}
              />
            </Suspense>
          ) : (
            <div className="flex h-full items-center justify-center bg-black/75 text-sm text-muted">机器人当前离线</div>
          )}

          {/* 悬浮字幕（开启走动摇杆时上移避让） */}
          <ChatOverlay
            botId={bot.id}
            className={walk ? "bottom-[8.8rem]" : undefined}
            enabled={overlayCfg.chatEnabled}
            maxLines={overlayCfg.chatMaxLines}
            showMs={overlayCfg.chatDurationSec * 1000}
            maxWidthPct={overlayCfg.chatMaxWidthPct}
            size={overlayCfg.chatSize}
            channels={overlayCfg.chatChannels}
          />

          {/* 顶部浮层：左上可折叠坐标状态 HUD + 右上精简高频按钮（NPC/箱子/人称/放大） */}
          <div className="pointer-events-none absolute inset-x-1.5 top-1.5 z-20 flex items-start justify-between gap-1.5 sm:inset-x-2 sm:top-2">
            {overlayCfg.showHud ? (
              <ViewerHud
                botId={bot.id}
                fallbackBot={bot}
                trafficKb={trafficKb}
                collapsed={hudCollapsed}
                onToggle={toggleHudCollapsed}
              />
            ) : (
              <span />
            )}
            <div className="pointer-events-none flex min-w-0 flex-1 flex-wrap items-center justify-end gap-1">
              {onOpenNearby && bot.online && (
                <>
                  <button
                    type="button"
                    onClick={() => onOpenNearby("npc")}
                    title="扫描附近 NPC / 生物（不关闭 3D 视角）"
                    className="pointer-events-auto flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-1 text-[10px] font-medium text-white shadow transition-colors hover:bg-black/80 sm:px-2 sm:text-[11px]"
                  >
                    <Search className="h-3 w-3 text-emerald-300" /> NPC
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenNearby("container")}
                    title="扫描附近容器 / 箱子（不关闭 3D 视角）"
                    className="pointer-events-auto flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-1 text-[10px] font-medium text-white shadow transition-colors hover:bg-black/80 sm:px-2 sm:text-[11px]"
                  >
                    <Boxes className="h-3 w-3 text-amber-300" /> 箱子
                  </button>
                </>
              )}
              {!walk && (
                <button
                  type="button"
                  onClick={() => setFirstPerson((v) => !v)}
                  title={firstPerson ? "切第三人称（自由转镜头，0 流量瞬切）" : "切第一人称（机器人视线，0 流量瞬切）"}
                  className="pointer-events-auto flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-1 text-[10px] text-white shadow transition-colors hover:bg-black/80 sm:px-2 sm:text-[11px]"
                >
                  {firstPerson ? (
                    <>
                      <Users className="h-3 w-3" />
                      <span className="sm:hidden">3P</span>
                      <span className="hidden sm:inline">三人称</span>
                    </>
                  ) : (
                    <>
                      <User className="h-3 w-3" />
                      <span className="sm:hidden">1P</span>
                      <span className="hidden sm:inline">一人称</span>
                    </>
                  )}
                </button>
              )}
              {!popout && onPopout && (
                <button
                  type="button"
                  onClick={onPopout}
                  title="放大"
                  className="pointer-events-auto rounded-md bg-black/60 px-1.5 py-1 text-white shadow transition-colors hover:bg-black/80 sm:px-2"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </button>
              )}
              {!popout && (
                <button
                  type="button"
                  onClick={closeViewer}
                  title="关闭 3D 视角（断开画面流并释放显卡/带宽占用）"
                  aria-label="关闭 3D 视角"
                  className="pointer-events-auto flex items-center gap-0.5 rounded-md bg-black/60 px-1.5 py-1 text-[10px] text-white shadow transition-colors hover:bg-danger/85 sm:px-2 sm:text-[11px]"
                >
                  <X className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">关闭</span>
                </button>
              )}
            </div>
          </div>

          {/* 第一人称：全屏拖动 = 转机器人视线（yaw + pitch）；锁视角时让位给原生竖向滚动；短按准心点选 / 右键直接交互 */}
          {dragTurn && (
            <div
              role="application"
              aria-label="第一人称视角操控区"
              className={cn(
                "absolute inset-0 z-[5] select-none",
                lockCamera ? "cursor-default touch-pan-y" : "cursor-grab touch-none active:cursor-grabbing",
              )}
              onPointerDown={(e) => {
                if (e.pointerType === "mouse" && e.button !== 0) return;
                activeDragPointersRef.current.add(e.pointerId);
                // P2-30：多指触控时作废点选资格并保持首指拖拽不被覆盖
                if (activeDragPointersRef.current.size > 1) {
                  dragTapRef.current = null;
                  return;
                }
                dragTapRef.current = {
                  pointerId: e.pointerId,
                  x: e.clientX,
                  y: e.clientY,
                  at: Date.now(),
                  moved: false,
                };
                if (lockCamera) return;
                dragRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  /* ignore */
                }
              }}
              onPointerMove={(e) => {
                if (
                  dragTapRef.current &&
                  dragTapRef.current.pointerId === e.pointerId &&
                  !dragTapRef.current.moved &&
                  Math.hypot(e.clientX - dragTapRef.current.x, e.clientY - dragTapRef.current.y) > 8
                ) {
                  dragTapRef.current.moved = true;
                }
                if (
                  lockCamera ||
                  activeDragPointersRef.current.size !== 1 ||
                  !dragRef.current ||
                  dragRef.current.pointerId !== e.pointerId
                ) {
                  return;
                }
                const dx = e.clientX - dragRef.current.x;
                const dy = e.clientY - dragRef.current.y;
                if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
                dragRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
                turnAcc.current.dx += dx;
                turnAcc.current.dy += dy;
                if (!turnAcc.current.raf) turnAcc.current.raf = requestAnimationFrame(flushTurn);
              }}
              onPointerUp={(e) => {
                activeDragPointersRef.current.delete(e.pointerId);
                const tap = dragTapRef.current;
                const wasTap =
                  e.type === "pointerup" &&
                  tap &&
                  tap.pointerId === e.pointerId &&
                  !tap.moved &&
                  activeDragPointersRef.current.size === 0 &&
                  (e.pointerType !== "mouse" || e.button === 0) &&
                  Date.now() - tap.at < 350;
                const isOwner = dragRef.current?.pointerId === e.pointerId;
                if (tap?.pointerId === e.pointerId) dragTapRef.current = null;
                if (isOwner || activeDragPointersRef.current.size === 0) {
                  stopDrag(isOwner);
                }
                if (wasTap) {
                  setPickCenterReq({ seq: ++pickSeqRef.current, mode: "select" });
                }
              }}
              onPointerCancel={(e) => {
                activeDragPointersRef.current.delete(e.pointerId);
                if (dragTapRef.current?.pointerId === e.pointerId) dragTapRef.current = null;
                if (dragRef.current?.pointerId === e.pointerId || activeDragPointersRef.current.size === 0) {
                  stopDrag(false);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setPickCenterReq({ seq: ++pickSeqRef.current, mode: "quickUse" });
              }}
            />
          )}

          {/* 触屏/窄屏右侧透明滑屏边缘：零占位、不重复显示滚动条，顺着右缘上下划直接滚动页面 */}
          {bot.online && !popout && !lockCamera && (
            <div
              aria-hidden="true"
              onPointerDown={(e) => e.stopPropagation()}
              className="viewer-edge-scroll absolute inset-y-0 right-0 z-[8] w-6 touch-pan-y select-none"
            />
          )}

          {/* 第一人称中心准心 + 快捷右键/攻击浮钮 */}
          {firstPerson && bot.online && (
            <>
              <div className="pointer-events-none absolute inset-0 z-[6] flex items-center justify-center">
                <div className="relative h-4 w-4 opacity-80">
                  <span className="absolute left-1/2 top-0 h-full w-0.5 -translate-x-1/2 bg-white shadow" />
                  <span className="absolute left-0 top-1/2 h-0.5 w-full -translate-y-1/2 bg-white shadow" />
                </div>
              </div>
              <div
                className={cn(
                  "absolute right-2 z-20 flex items-center gap-1.5",
                  walk ? "bottom-[8.8rem]" : "bottom-2",
                )}
              >
                <button
                  type="button"
                  onClick={() => setPickCenterReq({ seq: ++pickSeqRef.current, mode: "quickUse" })}
                  className="flex items-center gap-1 rounded-md border border-emerald-400/40 bg-emerald-600/85 px-2.5 py-1.5 text-xs font-medium text-white shadow backdrop-blur-sm active:scale-95"
                >
                  <Hand className="h-3.5 w-3.5" /> 右键交互
                </button>
                <button
                  type="button"
                  onClick={() => void cmd.control.tap(bot.id, "attack")}
                  className="flex items-center gap-1 rounded-md border border-rose-400/40 bg-rose-600/80 px-2.5 py-1.5 text-xs font-medium text-white shadow backdrop-blur-sm active:scale-95"
                >
                  <Swords className="h-3.5 w-3.5" /> 攻击
                </button>
              </div>
            </>
          )}

          {/* 3D 点选目标浮窗动作条（触屏点选或桌面左键选中 NPC/方块后弹出，支持一键右键/走近/攻击/踩点） */}
          {overlayCfg.showTargetBar && selectedTarget && bot.online && (
            <div
              className={cn(
                "absolute left-1/2 z-20 flex max-w-[calc(100%-0.75rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-lg border border-emerald-400/40 bg-black/75 px-2 py-1 text-[10px] text-white shadow-lg backdrop-blur-sm sm:gap-1.5 sm:px-2.5 sm:py-1.5 sm:text-[11px]",
                walk ? "top-11" : firstPerson ? "bottom-12" : "bottom-2",
              )}
            >
              {selectedTarget.type === "entity" ? (
                <>
                  <span className="max-w-[11rem] truncate font-medium text-emerald-300">
                    {selectedTarget.name || entityKindLabel(selectedTarget.kind)}
                  </span>
                  <span className="font-mono text-[10px] text-white/70">{selectedTarget.dist}m</span>
                  <button
                    type="button"
                    disabled={interacting}
                    onClick={() => void interactEntityTarget(selectedTarget)}
                    className="flex items-center gap-1 rounded bg-emerald-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-emerald-500 active:scale-95 disabled:opacity-50"
                  >
                    <Hand className="h-3 w-3" /> 右键交互
                  </button>
                  <button
                    type="button"
                    onClick={() => void gotoCoord(selectedTarget.x, selectedTarget.y, selectedTarget.z)}
                    className="flex items-center gap-1 rounded bg-white/15 px-2 py-0.5 text-[11px] text-white hover:bg-white/25 active:scale-95"
                  >
                    <Navigation className="h-3 w-3" /> 靠近
                  </button>
                  <button
                    type="button"
                    disabled={interacting}
                    onClick={() => void attackEntityTarget(selectedTarget)}
                    className="flex items-center gap-1 rounded bg-rose-600/80 px-2 py-0.5 text-[11px] text-white hover:bg-rose-500 active:scale-95 disabled:opacity-50"
                  >
                    <Swords className="h-3 w-3" /> 攻击
                  </button>
                </>
              ) : (
                <>
                  <span className="font-mono text-emerald-300">
                    方块 {selectedTarget.x},{selectedTarget.y},{selectedTarget.z}
                  </span>
                  <span className="font-mono text-[10px] text-white/70">{selectedTarget.dist}m</span>
                  <button
                    type="button"
                    disabled={interacting}
                    onClick={() => void interactBlockTarget(selectedTarget)}
                    className="flex items-center gap-1 rounded bg-emerald-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-emerald-500 active:scale-95 disabled:opacity-50"
                  >
                    <Hand className="h-3 w-3" /> 右键方块
                  </button>
                  <button
                    type="button"
                    onClick={() => void gotoCoord(selectedTarget.x, selectedTarget.y + 1, selectedTarget.z)}
                    className="flex items-center gap-1 rounded bg-white/15 px-2 py-0.5 text-[11px] text-white hover:bg-white/25 active:scale-95"
                  >
                    <Navigation className="h-3 w-3" /> 走过去
                  </button>
                  <button
                    type="button"
                    onClick={() => addMarkPoint(selectedTarget.x, selectedTarget.y + 1, selectedTarget.z)}
                    className="flex items-center gap-1 rounded bg-white/15 px-2 py-0.5 text-[11px] text-white hover:bg-white/25 active:scale-95"
                  >
                    <MapPin className="h-3 w-3 text-emerald-400" /> 踩点
                  </button>
                </>
              )}
              <button
                type="button"
                title="取消选中"
                onClick={() => setSelectedTarget(null)}
                className="rounded p-0.5 text-white/60 hover:bg-white/15 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* 走动摇杆 */}
          {walk && (
            <div className="pointer-events-none absolute inset-0 z-10">
              <div className="absolute bottom-3 left-3">
                <Joystick onVector={onVector} />
              </div>
              <div className="absolute bottom-3 right-3 flex flex-col items-center gap-2">
                <HoldButton
                  title="跳"
                  className="h-12 w-12 rounded-full border border-white/20 bg-black/35 text-white backdrop-blur-sm active:bg-white/30"
                  onPress={() => {
                    manualHeldRef.current = true;
                    cmd.control.set(bot.id, { jump: true });
                  }}
                  onRelease={() => {
                    manualHeldRef.current = false;
                    cmd.control.set(bot.id, { jump: false });
                  }}
                >
                  <ChevronUp className="h-6 w-6" />
                </HoldButton>
                <div className="flex gap-2">
                  <HoldButton
                    title="左转"
                    className="h-11 w-11 rounded-full border border-white/20 bg-black/35 text-white backdrop-blur-sm active:bg-white/30"
                    onTick={() => cmd.control.turn(bot.id, -0.32)}
                  >
                    <RotateCcw className="h-5 w-5" />
                  </HoldButton>
                  <HoldButton
                    title="右转"
                    className="h-11 w-11 rounded-full border border-white/20 bg-black/35 text-white backdrop-blur-sm active:bg-white/30"
                    onTick={() => cmd.control.turn(bot.id, 0.32)}
                  >
                    <RotateCw className="h-5 w-5" />
                  </HoldButton>
                </div>
              </div>
            </div>
          )}
      </div>

      {/* 控制区：第一排操控与高频操作 + 第二排画面设置（把次高频按键从 3D 画布请出来，不遮挡画面） */}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant={walk ? "primary" : "ghost"} onClick={toggleWalk} disabled={!bot.online}>
          <Gamepad2 className="h-3.5 w-3.5" /> {walk ? "停操控" : "操控"}
        </Button>
        <Button
          size="sm"
          variant={lockCamera ? "secondary" : "ghost"}
          onClick={() => setLockCamera((v) => !v)}
          className={lockCamera ? "border border-warning/40 bg-warning/15 text-warning" : undefined}
          title="锁定 3D 镜头旋转，方便在画面上直接上下滑动滚动页面（仍可点选 NPC/方块）"
        >
          {lockCamera ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
          {lockCamera ? "已锁视角" : "锁视角"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={markHere}
          disabled={!bot.online}
          title="记录当前位置到踩点列表（可连续踩多个，导出为路线脚本）"
        >
          <MapPin className="h-3.5 w-3.5 text-emerald-400" /> 踩点
        </Button>
        {marks.length > 0 && (
          <Button size="sm" variant={showMarks ? "secondary" : "ghost"} onClick={() => setShowMarks((v) => !v)}>
            <ListChecks className="h-3.5 w-3.5" /> {marks.length} 点
          </Button>
        )}
        <Button size="sm" variant={showScripts ? "secondary" : "ghost"} onClick={() => setShowScripts((v) => !v)}>
          <ScrollText className="h-3.5 w-3.5" /> 脚本
        </Button>
        <Button size="sm" variant={showMods ? "secondary" : "ghost"} onClick={() => setShowMods((v) => !v)}>
          模块
          <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", showMods && "rotate-180")} />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto text-danger hover:bg-danger/10"
          disabled={!bot.online}
          title="停止脚本 + 正在执行的模块 + 移动操控；定时脚本保留（到点照常运行）"
          onClick={async () => {
            const r = await cmd.moduleAction(bot.id, "bot", "stopAll");
            pushToast(r.ok ? "已停止所有操作（定时脚本保留）" : r.error || "停止失败", r.ok ? "success" : "error");
          }}
        >
          <Square className="h-3.5 w-3.5" /> 全停
        </Button>
      </div>

      {/* 第二排：画面显示与设置工具条 */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/70 bg-surface-2/40 px-2 py-1">
        <select
          value={viewDist}
          onChange={(e) => {
            const v = Number(e.target.value);
            setViewDist(v);
            try {
              localStorage.setItem(DIST_KEY, String(v));
            } catch {
              /* ignore */
            }
          }}
          title="视距（区块数）：实时增量调整，不重连"
          className="h-7 cursor-pointer rounded-md border border-border bg-surface px-2 text-xs text-fg outline-none hover:bg-surface-2"
        >
          {DIST_OPTIONS.map((o) => (
            <option key={o.v} value={o.v}>
              视距·{o.label}
            </option>
          ))}
        </select>
        <Button
          size="sm"
          variant="ghost"
          onClick={toggleFlatColor}
          title={flatColor ? "当前极速纯色（点击切回 1.12 像素贴图）" : "当前 1.12 像素贴图（点击切极速纯色更省 GPU）"}
        >
          <Sparkles className="h-3.5 w-3.5" /> {flatColor ? "纯色" : "材质"}
        </Button>
        <Button
          size="sm"
          variant={showNames ? "secondary" : "ghost"}
          onClick={toggleShowNames}
          title={showNames ? "点击隐藏实体名牌（选中目标仍保留名牌）" : "点击显示实体名牌"}
        >
          <Tag className="h-3.5 w-3.5" /> 名牌
        </Button>
        {!firstPerson && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setResetOrbitSeq((k) => k + 1)}
            title="复位第三人称镜头（不重连视角流）"
          >
            <Compass className="h-3.5 w-3.5" /> 复位
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setTrafficKb(0);
            setReloadKey((k) => k + 1);
          }}
          disabled={!bot.online}
          title="重连视角流并复位镜头（不影响机器人）"
        >
          <RefreshCw className="h-3.5 w-3.5" /> 重载
        </Button>
        <Button
          size="sm"
          variant={showOverlayCfg ? "secondary" : "ghost"}
          onClick={() => setShowOverlayCfg((v) => !v)}
          title="配置 3D 视角内的信息浮窗（显示条数、停留时长、宽度、位置开关）"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" /> 浮窗
        </Button>
        {!popout && (
          <Button
            size="sm"
            variant="ghost"
            onClick={closeViewer}
            className="text-muted hover:bg-danger/10 hover:text-danger"
            title="关闭 3D 视角，断开画面流并释放内存与 GPU"
          >
            <X className="h-3.5 w-3.5" /> 关闭视角
          </Button>
        )}
        <button
          type="button"
          onClick={() => setShowHelp((v) => !v)}
          title="操作说明"
          className={cn(
            "ml-auto flex h-6 w-6 items-center justify-center rounded-full border text-[11px] transition-colors",
            showHelp ? "border-accent/40 bg-accent/15 text-accent" : "border-border text-muted hover:text-fg",
          )}
        >
          ?
        </button>
      </div>

      {/* 踩点列表 */}
      {showMarks && marks.length > 0 && (
        <div className="rounded-lg border border-border bg-surface-2/40 p-2">
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {marks.map((m, i) => (
              <div key={m.at} className="flex items-center justify-between gap-2 rounded bg-surface px-2 py-1 text-xs">
                <span className="font-mono tabular-nums text-muted">#{i + 1}</span>
                <span className="min-w-0 flex-1 truncate font-mono">
                  {m.x}, {m.y}, {m.z}
                </span>
                <button
                  type="button"
                  title="前往此点"
                  disabled={!bot.online}
                  onClick={async () => {
                    const r = await cmd.moduleAction(bot.id, "move", "goto", { x: m.x, y: m.y, z: m.z });
                    pushToast(r.ok ? `前往 #${i + 1}…` : r.error || "寻路失败", r.ok ? "success" : "error");
                  }}
                  className="rounded p-1 text-muted transition hover:bg-surface-2 hover:text-fg active:scale-90 disabled:opacity-40"
                >
                  <Navigation className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  title="删除"
                  onClick={() => removeMark(m.at)}
                  className="rounded p-1 text-muted transition hover:bg-surface-2 hover:text-danger active:scale-90"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
          <div className="mt-1.5 flex items-center justify-between">
            <span className="text-[11px] text-muted">按顺序踩点 → 导出成「依次走过去」的路线脚本</span>
            <div className="flex gap-1.5">
              <Button size="sm" variant="ghost" onClick={clearMarks.onClick}>
                {clearMarks.arming ? <span className="text-danger">确认清空?</span> : "清空"}
              </Button>
              <Button size="sm" variant="secondary" onClick={exportRoute}>
                导出路线脚本
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* 脚本快捷条 */}
      {showScripts && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-surface-2/40 p-2">
          {liveScript ? (
            <Button
              size="sm"
              variant="danger"
              onClick={async () => {
                await cmd.script.stop(bot.id);
                pushToast("已停止脚本", "info");
              }}
            >
              <Square className="h-3.5 w-3.5" /> 停止「{liveScript}」
            </Button>
          ) : scriptList.length === 0 ? (
            <span className="px-1 text-[11px] text-muted">本服还没有脚本（「脚本」标签可新建/录制）</span>
          ) : (
            scriptList.slice(0, 12).map((s) => (
              <button
                type="button"
                key={s.name}
                disabled={!bot.online}
                onClick={async () => {
                  const r = await cmd.script.start(bot.id, s.name);
                  pushToast(r.ok ? `运行「${s.name}」` : r.error || "运行失败", r.ok ? "success" : "error");
                }}
                className="flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-xs transition-colors hover:border-accent hover:bg-accent/10 active:scale-95 disabled:opacity-40"
              >
                <Play className="h-3 w-3" /> {s.name}
              </button>
            ))
          )}
        </div>
      )}

      {showMods && <ViewerModsBar botId={bot.id} fallbackBot={bot} />}

      {showOverlayCfg && <ViewerOverlayConfigPanel cfg={overlayCfg} onChange={updateOverlayCfg} />}

      {showHelp && (
        <p className="rounded-lg border border-border bg-surface-2/40 px-3 py-2 text-[11px] leading-relaxed text-muted">
          <span className="text-fg">交互</span>：点选（触屏短按/左键）3D 里的 NPC 或方块可弹出操作条（一键右键/靠近/攻击/踩点），点右上角
          <span className="text-fg"> NPC / 箱子 </span>可不关闭 3D 直接弹窗选择；电脑端支持直接<span className="text-fg">鼠标右键</span>场景物体；
          <span className="text-fg">手机滑屏</span>：沿右侧滚动条边缘上下滑动，或点下方<span className="text-fg">锁视角</span>后直接在画面滑动翻页（不误转镜头）；开「操控」后可用 WASD / 摇杆走动。
        </p>
      )}

      {popout && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
          className="flex gap-2"
        >
          <Input
            value={cmdText}
            onChange={(e) => setCmdText(e.target.value)}
            placeholder="边看边发指令 / 聊天…"
            disabled={!bot.online}
          />
          <Button type="submit" variant="primary" disabled={!bot.online || !cmdText.trim()}>
            <Send className="h-4 w-4" />
          </Button>
        </form>
      )}
    </div>
  );
}
