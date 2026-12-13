import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Blocks,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Crosshair,
  Eye,
  EyeOff,
  Play,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { Badge, Button, Input, Switch } from "@/components/ui/primitives";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/clipboard";
import { cmd } from "@/lib/engine";
import { useStore } from "@/store/useStore";
import {
  type BotScript,
  RISKY_SCRIPT_DOS,
  type ScriptStep,
  optimizeRecordedSteps,
  validateBotScript,
} from "@mcbot/protocol";
import {
  type FieldPickerKind,
  STEP_CATEGORIES,
  STEP_MAP,
  STEP_TYPES,
  type StepCategory,
  type StepFieldDef,
  TRIGGER_TYPES,
} from "./stepDefs";

type Mode = "visual" | "json";
interface EditScript {
  name: string;
  enabled: boolean;
  description: string;
  loop: boolean;
  loopDelay: string | number;
  server: string; // 适用服务器 host；空=通用
  category: string; // 分类/文件夹；空=未分类
  trigger: { type: string; value?: string | number };
  steps: any[];
}

// UIFEAT-5：给每个步骤分配稳定 id 当 React key——编辑/上下移动/嵌套重排时 key 不随下标漂移，
// 避免输入焦点/非受控态串到错行。仅用于编辑期，保存前用 stripKeys 全部剔除（见 toScript），
// 因此不会进入下发给引擎的 payload（引擎按 step.do 派发并会遍历步骤字段，不应见到 __key）。
const STEP_KEY = "__key";
let stepKeySeq = 0;
const newStepKey = () => `s${++stepKeySeq}`;

const RISKY_SET = new Set<string>(RISKY_SCRIPT_DOS);

const isStepObj = (v: any): boolean => !!v && typeof v === "object" && !Array.isArray(v);

/** 递归给步骤及其嵌套容器步骤补上稳定 __key（已有则保留）。 */
function assignKeys(steps: any[]): any[] {
  if (!Array.isArray(steps)) return [];
  return steps.map((st) => {
    if (!isStepObj(st)) return st;
    const out = { ...st };
    if (typeof out[STEP_KEY] !== "string") out[STEP_KEY] = newStepKey();
    for (const k of Object.keys(out)) {
      if (k !== STEP_KEY && Array.isArray(out[k]) && out[k].some(isStepObj)) out[k] = assignKeys(out[k]);
    }
    return out;
  });
}

/** 递归剔除 __key，得到对外（保存/引擎）干净的步骤数组。 */
function stripKeys(steps: any[]): ScriptStep[] {
  if (!Array.isArray(steps)) return [];
  return steps.map((st) => {
    if (!isStepObj(st)) return st;
    const out: any = {};
    for (const k of Object.keys(st)) {
      if (k === STEP_KEY) continue;
      out[k] = Array.isArray(st[k]) && st[k].some(isStepObj) ? stripKeys(st[k]) : st[k];
    }
    return out;
  });
}

function countNestedSteps(step: any): number {
  let n = 0;
  for (const k of ["steps", "then", "else"]) {
    if (Array.isArray(step?.[k])) {
      for (const child of step[k]) {
        n += 1 + countNestedSteps(child);
      }
    }
  }
  return n;
}

// UIFEAT-8：最小脚本形状校验——对象 + 字符串 name + 数组 steps。
function isValidScriptShape(x: any): x is BotScript {
  return !!x && typeof x === "object" && !Array.isArray(x) && typeof x.name === "string" && Array.isArray(x.steps);
}

function toEdit(s: BotScript | null, defaultServer = ""): EditScript {
  if (!s) {
    return {
      name: "新脚本",
      enabled: true,
      description: "",
      loop: false,
      loopDelay: "",
      server: defaultServer,
      category: "",
      trigger: { type: "manual" },
      steps: [],
    };
  }
  return {
    name: s.name || "新脚本",
    enabled: s.enabled !== false,
    description: s.description ?? "",
    loop: !!s.loop,
    loopDelay: s.loopDelay ?? "",
    server: s.server ?? "",
    category: s.category ?? "",
    trigger: { type: s.trigger?.type || "manual", value: s.trigger?.value },
    steps: Array.isArray(s.steps) ? assignKeys(JSON.parse(JSON.stringify(s.steps))) : [],
  };
}

function toScript(e: EditScript): BotScript {
  const trigger: any = { type: e.trigger.type };
  if (e.trigger.value !== undefined && e.trigger.value !== "") trigger.value = e.trigger.value;
  const out: any = { name: e.name.trim(), loop: e.loop, trigger, steps: stripKeys(e.steps) };
  if (!e.enabled) out.enabled = false;
  if (e.description.trim()) out.description = e.description.trim();
  if (e.loop && e.loopDelay !== "" && Number.isFinite(Number(e.loopDelay)) && Number(e.loopDelay) > 0) {
    out.loopDelay = Number(e.loopDelay);
  }
  if (e.server) out.server = e.server;
  if (e.category.trim()) out.category = e.category.trim();
  return out as BotScript;
}

function listIdFor(picker?: FieldPickerKind, key?: string): string | undefined {
  if (picker === "location") return "mc-locations";
  if (picker === "script") return "mc-scripts";
  if (picker === "gui_item") return "mc-gui-items";
  if (picker === "item" || key === "item") return "mc-items";
  if (picker === "entity" || key === "entity" || key === "target") return "mc-entities";
  if (picker === "player" || key === "player") return "mc-players";
  return undefined;
}

export default function ScriptEditor({
  open,
  initial,
  botId,
  categories = [],
  scriptNames = [],
  onClose,
  onSave,
}: {
  open: boolean;
  initial: BotScript | null;
  botId?: string;
  categories?: string[];
  scriptNames?: string[];
  onClose: () => void;
  onSave: (script: BotScript) => void;
}) {
  const [mode, setMode] = useState<Mode>("visual");
  const [s, setS] = useState<EditScript>(toEdit(initial));
  const [json, setJson] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [lintOpen, setLintOpen] = useState(false);
  const [items, setItems] = useState<string[]>([]);
  const [entities, setEntities] = useState<string[]>([]);
  const [players, setPlayers] = useState<string[]>([]);

  const bot = useStore((st) => st.bots.find((b) => b.id === botId));
  const runtime = useStore((st) => (botId ? st.scriptRuntime[botId] : undefined));
  const openWin = useStore((st) =>
    botId ? st.windows[botId] ?? (bot?.username ? st.windows[bot.username] : null) : null,
  );
  const pushToast = useStore((st) => st.pushToast);
  const baselineRef = useRef("");

  const closeArmedAt = useRef(0);
  function requestClose() {
    let now: string;
    if (mode === "json") {
      try {
        now = JSON.stringify(JSON.parse(json));
      } catch {
        now = "__invalid__";
      }
    } else {
      now = JSON.stringify(toScript(s));
    }
    if (now !== baselineRef.current && Date.now() - closeArmedAt.current > 3000) {
      closeArmedAt.current = Date.now();
      pushToast("有未保存的修改——3 秒内再点一次关闭/取消将丢弃", "info");
      return;
    }
    closeArmedAt.current = 0;
    onClose();
  }
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  useEffect(() => {
    if (!open) return;
    const prevFocused = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") requestCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      if (prevFocused && document.contains(prevFocused)) prevFocused.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const init = toEdit(initial, bot?.host || "");
    setS(init);
    baselineRef.current = JSON.stringify(toScript(init));
    setMode("visual");
    setErr(null);
    setLintOpen(false);
    let cancelled = false;
    if (botId) {
      cmd.observe(botId).then((r) => {
        if (cancelled || !r.ok || !r.data) return;
        const o: any = r.data;
        setItems(Array.from(new Set((o.inventory || []).map((i: any) => i.name).filter(Boolean))));
        setEntities(Array.from(new Set((o.nearbyEntities || []).map((e: any) => e.name).filter(Boolean))));
        setPlayers(Array.from(new Set((o.nearbyPlayers || []).map((p: any) => p.name).filter(Boolean))));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [open, initial, botId]);

  const knownLocations = useMemo(
    () => (bot?.savedLocations || []).map((l) => l.name).filter(Boolean),
    [bot?.savedLocations],
  );

  const otherScripts = useMemo(
    () => scriptNames.filter((n) => n && n !== s.name.trim()),
    [scriptNames, s.name],
  );

  const guiItemNames = useMemo(() => {
    const set = new Set<string>(items);
    if (openWin?.slots) {
      for (const sl of openWin.slots) {
        if (sl?.name) set.add(sl.name);
      }
    }
    return Array.from(set);
  }, [openWin, items]);

  const currentScriptCandidate = useMemo<BotScript | null>(() => {
    if (mode === "visual") return toScript(s);
    try {
      const parsed = JSON.parse(json);
      return isValidScriptShape(parsed) ? { ...parsed, steps: stripKeys(parsed.steps) } : null;
    } catch {
      return null;
    }
  }, [mode, s, json]);

  const lint = useMemo(() => {
    if (!currentScriptCandidate) return null;
    return validateBotScript(currentScriptCandidate, {
      knownLocations: bot ? knownLocations : undefined,
      knownScripts: scriptNames,
    });
  }, [currentScriptCandidate, bot, knownLocations, scriptNames]);

  const optimizePreview = useMemo(() => {
    if (mode !== "visual") return null;
    return optimizeRecordedSteps(stripKeys(s.steps));
  }, [mode, s.steps]);

  const optimizeTotal = optimizePreview
    ? optimizePreview.stats.mergedWaits +
      optimizePreview.stats.insertedGuiWaits +
      optimizePreview.stats.collapsedEquips +
      optimizePreview.stats.droppedEdgeWaits
    : 0;

  if (!open) return null;

  function switchMode(next: Mode) {
    setErr(null);
    if (next === "json") {
      setJson(JSON.stringify(toScript(s), null, 2));
      setMode("json");
    } else {
      let parsed: any;
      try {
        parsed = JSON.parse(json);
      } catch (e: any) {
        return setErr(`JSON 解析失败：${e.message}`);
      }
      if (!isValidScriptShape(parsed)) {
        return setErr("不是合规脚本：需要对象且含字符串 name 与数组 steps");
      }
      setS(toEdit(parsed, bot?.host || ""));
      setMode("visual");
    }
  }

  function save() {
    if (mode === "json") {
      let parsed: any;
      try {
        parsed = JSON.parse(json);
      } catch (e: any) {
        return setErr(`JSON 解析失败：${e.message}`);
      }
      if (!isValidScriptShape(parsed)) {
        return setErr("不是合规脚本：需要对象且含字符串 name 与数组 steps");
      }
      if (!parsed.name.trim()) return setErr("脚本名称不能为空");
      onSave({ ...parsed, name: parsed.name.trim(), steps: stripKeys(parsed.steps) });
    } else {
      if (!s.name.trim()) return setErr("脚本名称不能为空");
      onSave(toScript(s));
    }
  }

  function applyOptimize() {
    if (!optimizePreview || optimizeTotal === 0) return;
    const { mergedWaits, insertedGuiWaits, collapsedEquips, droppedEdgeWaits } = optimizePreview.stats;
    setS((p) => ({ ...p, steps: assignKeys(optimizePreview.steps) }));
    const parts: string[] = [];
    if (mergedWaits) parts.push(`合并等待 ${mergedWaits}`);
    if (insertedGuiWaits) parts.push(`改用等待GUI ${insertedGuiWaits}`);
    if (collapsedEquips) parts.push(`合并重复装备 ${collapsedEquips}`);
    if (droppedEdgeWaits) parts.push(`清理首尾等待 ${droppedEdgeWaits}`);
    pushToast(`已清洗步骤（${parts.join("、")}）`, "success");
  }

  async function handleTestRun() {
    if (!botId || !bot?.online) return;
    if (runtime?.status === "running") {
      await cmd.script.stop(botId);
      return;
    }
    if (!currentScriptCandidate) {
      setErr("请先修正脚本 JSON 语法后再试跑");
      return;
    }
    if (lint && !lint.ok) {
      setLintOpen(true);
      pushToast("脚本存在错误项，请先修复后再试跑", "error");
      return;
    }
    if (currentScriptCandidate.steps.length === 0) {
      pushToast("请至少添加一个步骤后再试跑", "info");
      return;
    }
    const r = await cmd.script.testRun(
      botId,
      currentScriptCandidate.steps,
      `试跑：${currentScriptCandidate.name || "草稿"}`,
    );
    if (r.ok) pushToast("草稿已开始试跑（不会覆盖已保存脚本）", "success");
    else pushToast(r.error || "试跑失败", "error");
  }

  async function handleCopyJson() {
    const rawText = mode === "json" ? json : JSON.stringify(toScript(s), null, 2);
    if (await copyText(rawText)) pushToast("脚本 JSON 已复制", "success");
    else pushToast("复制失败", "error");
  }

  const triggerDef = TRIGGER_TYPES.find((t) => t.type === s.trigger.type);
  const errorCount = lint ? lint.issues.filter((i) => i.severity === "error").length : 0;
  const warnCount = lint ? lint.issues.filter((i) => i.severity === "warning").length : 0;
  const riskyCount = lint ? lint.riskySteps.length : 0;
  const isRunning = runtime?.status === "running";
  const trimmedName = s.name.trim();
  const matchesThisScript =
    !!runtime?.name && (runtime.name === trimmedName || runtime.name === `试跑：${trimmedName || "草稿"}`);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="脚本编辑器"
    >
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={requestClose} aria-hidden />
      <div className="relative z-10 flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-2xl">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="text-sm font-semibold">脚本编辑器</h2>
            {lint && (
              <button
                type="button"
                onClick={() => setLintOpen((v) => !v)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors",
                  errorCount > 0
                    ? "bg-danger/15 text-danger"
                    : warnCount > 0 || riskyCount > 0
                      ? "bg-warning/15 text-warning"
                      : "bg-success/15 text-success",
                )}
                title="点击展开/收起静态检查结果"
              >
                {errorCount > 0
                  ? `${errorCount} 错误${warnCount ? ` · ${warnCount} 警告` : ""}`
                  : warnCount > 0
                    ? `${warnCount} 警告`
                    : riskyCount > 0
                      ? `通过 · ${riskyCount} 风险提示`
                      : "检查通过"}
              </button>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => switchMode("visual")}
              className={cn("rounded-md px-2.5 py-1 text-xs", mode === "visual" ? "bg-surface-2 text-fg" : "text-muted")}
            >
              <Blocks className="mr-1 inline h-3.5 w-3.5" />
              积木
            </button>
            <button
              type="button"
              onClick={() => switchMode("json")}
              className={cn("rounded-md px-2.5 py-1 text-xs", mode === "json" ? "bg-surface-2 text-fg" : "text-muted")}
            >
              <Code2 className="mr-1 inline h-3.5 w-3.5" />
              JSON
            </button>
            <button type="button" onClick={requestClose} aria-label="关闭" className="ml-1 text-muted hover:text-fg">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 静态预检折叠明细 + 试跑实时状态栏 */}
        {(lintOpen && lint && lint.issues.length > 0) || (matchesThisScript && (isRunning || runtime?.error)) ? (
          <div className="shrink-0 space-y-1.5 border-b border-border bg-surface-2/40 px-4 py-2 text-xs sm:px-5">
            {matchesThisScript && (isRunning || runtime?.error) && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                {isRunning ? (
                  <span className="flex items-center gap-1.5 text-success">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-success" />
                    正在执行：{runtime?.action ?? "准备中"}
                    {runtime?.path ? <span className="text-muted">@ {runtime.path}</span> : null}
                  </span>
                ) : (
                  <span className="text-muted">上次运行状态</span>
                )}
                {runtime?.error && (
                  <span className="text-danger">
                    [{runtime.error.action || "-"} @ {runtime.error.path || "-"}] {runtime.error.message}
                  </span>
                )}
              </div>
            )}
            {lintOpen && lint && lint.issues.length > 0 && (
              <div className="max-h-28 space-y-1 overflow-y-auto pt-0.5">
                {lint.issues.map((iss, idx) => (
                  <div
                    // biome-ignore lint/suspicious/noArrayIndexKey: 静态检查瞬时列表，无自然唯一键
                    key={`${iss.code}-${iss.path}-${idx}`}
                    className={cn(
                      "flex items-start gap-1.5 rounded px-2 py-1 text-[11px]",
                      iss.severity === "error"
                        ? "bg-danger/10 text-danger"
                        : iss.severity === "warning"
                          ? "bg-warning/10 text-warning"
                          : "bg-surface text-muted",
                    )}
                  >
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span>
                      <span className="font-mono font-semibold">[{iss.path}]</span> {iss.message}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
          {mode === "visual" ? (
            <div className="space-y-4">
              <div className="grid grid-cols-[1fr_auto] items-end gap-3">
                <label className="block">
                  <span className="mb-1.5 block text-xs font-medium text-muted">脚本名称</span>
                  <Input value={s.name} onChange={(e) => setS((p) => ({ ...p, name: e.target.value }))} />
                </label>
                <label className="flex items-center gap-2 pb-2">
                  <span className="text-sm">循环</span>
                  <Switch checked={s.loop} onChange={(v) => setS((p) => ({ ...p, loop: v }))} />
                </label>
              </div>

              {s.loop && (
                <label className="block">
                  <span className="mb-1.5 block text-xs font-medium text-muted">循环间隔（秒，可选，0=紧接下一轮）</span>
                  <Input
                    type="number"
                    min={0}
                    step={0.5}
                    value={String(s.loopDelay ?? "")}
                    placeholder="0"
                    onChange={(e) => {
                      const raw = e.target.value;
                      if (raw === "") {
                        setS((p) => ({ ...p, loopDelay: "" }));
                        return;
                      }
                      const n = Number(raw);
                      setS((p) => ({
                        ...p,
                        loopDelay: Number.isFinite(n) && String(n) === raw ? n : raw,
                      }));
                    }}
                  />
                </label>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1.5 block text-xs font-medium text-muted">适用服务器</span>
                  <select
                    value={s.server}
                    onChange={(e) => setS((p) => ({ ...p, server: e.target.value }))}
                    className="h-9 w-full rounded-lg border border-border bg-surface px-2 text-sm outline-none focus:ring-2 focus:ring-accent/50"
                  >
                    <option value="">通用（所有服务器都显示）</option>
                    {bot?.host && <option value={bot.host}>仅本服：{bot.note || bot.host}</option>}
                    {s.server && s.server !== bot?.host && <option value={s.server}>仅：{s.server}</option>}
                  </select>
                </label>

                <label className="block">
                  <span className="mb-1.5 block text-xs font-medium text-muted">分类（可选，脚本页按此分组）</span>
                  <Input
                    list="script-cats"
                    value={s.category}
                    onChange={(e) => setS((p) => ({ ...p, category: e.target.value }))}
                    placeholder="如 地点传送 / 领取奖励"
                  />
                </label>
              </div>

              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-muted">备注说明（可选）</span>
                <Input
                  value={s.description}
                  onChange={(e) => setS((p) => ({ ...p, description: e.target.value }))}
                  placeholder="简述脚本用途或运行前提"
                />
              </label>

              <div className="flex flex-wrap items-end gap-3">
                <label className="block min-w-[140px] flex-1">
                  <span className="mb-1.5 block text-xs font-medium text-muted">触发方式</span>
                  <select
                    value={s.trigger.type}
                    onChange={(e) => setS((p) => ({ ...p, trigger: { type: e.target.value } }))}
                    className="h-9 w-full rounded-lg border border-border bg-surface px-2 text-sm outline-none focus:ring-2 focus:ring-accent/50"
                  >
                    {TRIGGER_TYPES.map((t) => (
                      <option key={t.type} value={t.type}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </label>
                {triggerDef?.valueLabel && (
                  <label className="block min-w-[140px] flex-1">
                    <span className="mb-1.5 block text-xs font-medium text-muted">{triggerDef.valueLabel}</span>
                    <Input
                      value={String(s.trigger.value ?? "")}
                      placeholder={triggerDef.valuePlaceholder}
                      onChange={(e) =>
                        setS((p) => ({ ...p, trigger: { ...p.trigger, value: e.target.value } }))
                      }
                    />
                  </label>
                )}
                {s.trigger.type !== "manual" && (
                  <label className="flex items-center gap-2 pb-1.5">
                    <span className="text-xs text-muted">启用自动触发</span>
                    <Switch checked={s.enabled} onChange={(v) => setS((p) => ({ ...p, enabled: v }))} />
                  </label>
                )}
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted">步骤（{s.steps.length}）</span>
                  {optimizeTotal > 0 && (
                    <Button type="button" size="sm" variant="secondary" onClick={applyOptimize}>
                      <Sparkles className="h-3.5 w-3.5 text-accent" /> 一键清洗录制（{optimizeTotal}）
                    </Button>
                  )}
                </div>
                <StepList
                  steps={s.steps}
                  onChange={(steps) => setS((p) => ({ ...p, steps }))}
                  depth={0}
                  basePath=""
                  botPos={bot?.pos ?? null}
                  activePath={isRunning && matchesThisScript ? runtime?.path : undefined}
                  errorPath={matchesThisScript ? runtime?.error?.path : undefined}
                />
              </div>
            </div>
          ) : (
            <textarea
              value={json}
              onChange={(e) => setJson(e.target.value)}
              spellCheck={false}
              className="h-80 w-full rounded-lg border border-border bg-surface-2/50 p-3 font-mono text-xs outline-none focus:ring-2 focus:ring-accent/50"
            />
          )}

          {err && <div className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{err}</div>}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 sm:px-5">
          <div className="flex flex-wrap gap-1.5">
            {botId && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={!bot?.online}
                onClick={handleTestRun}
                title={bot?.online ? "临时试跑当前草稿步骤，不写入脚本库" : "机器人离线，无法试跑"}
              >
                {isRunning ? <Square className="h-3.5 w-3.5 text-danger" /> : <Play className="h-3.5 w-3.5 text-success" />}
                {isRunning ? "停止试跑" : "试跑"}
              </Button>
            )}
            <Button type="button" size="sm" variant="ghost" onClick={handleCopyJson}>
              <Copy className="h-3.5 w-3.5" /> 复制 JSON
            </Button>
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="ghost" onClick={requestClose}>
              取消
            </Button>
            <Button type="button" variant="primary" onClick={save}>
              保存
            </Button>
          </div>
        </div>
      </div>

      {/* 自动补全数据源（实时感知 + 已保存地点 + 脚本库 + 当前打开窗口） */}
      <datalist id="script-cats">
        {categories.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
      <datalist id="mc-locations">
        {knownLocations.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      <datalist id="mc-scripts">
        {otherScripts.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      <datalist id="mc-gui-items">
        {guiItemNames.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      <datalist id="mc-items">
        {items.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      <datalist id="mc-entities">
        {entities.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      <datalist id="mc-players">
        {players.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
    </div>,
    document.body,
  );
}

function StepList({
  steps,
  onChange,
  depth,
  basePath,
  botPos,
  activePath,
  errorPath,
}: {
  steps: any[];
  onChange: (s: any[]) => void;
  depth: number;
  basePath: string;
  botPos: { x: number; y: number; z: number } | null;
  activePath?: string;
  errorPath?: string;
}) {
  function add(doType: string, atIndex?: number) {
    const def = STEP_MAP[doType];
    const step: any = { do: doType, [STEP_KEY]: newStepKey() };
    def?.fields.forEach((f) => {
      if (f.optional) return;
      step[f.k] =
        f.type === "number" ? 0 : f.type === "bool" ? false : f.type === "select" ? f.options?.[0]?.value ?? "" : "";
    });
    def?.containers?.forEach((c) => {
      step[c.key] = [];
    });
    if (atIndex == null) {
      onChange([...steps, step]);
    } else {
      const a = steps.slice();
      a.splice(atIndex, 0, step);
      onChange(a);
    }
  }

  const update = (i: number, k: string, v: any) => {
    const a = steps.slice();
    const next = { ...a[i] };
    if (v === undefined) delete next[k];
    else next[k] = v;
    a[i] = next;
    onChange(a);
  };

  const patchStep = (i: number, patch: Record<string, any>) => {
    const a = steps.slice();
    const next = { ...a[i] };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    a[i] = next;
    onChange(a);
  };

  const duplicate = (i: number) => {
    const rawCopy = stripKeys([steps[i]])[0];
    const keyed = assignKeys([JSON.parse(JSON.stringify(rawCopy))])[0];
    const a = steps.slice();
    a.splice(i + 1, 0, keyed);
    onChange(a);
  };

  const move = (i: number, d: number) => {
    const a = steps.slice();
    const j = i + d;
    if (j < 0 || j >= a.length) return;
    [a[i], a[j]] = [a[j], a[i]];
    onChange(a);
  };

  const del = (i: number) => onChange(steps.filter((_, idx) => idx !== i));

  return (
    <div className="space-y-2">
      {steps.length === 0 && (
        <p className="rounded-lg border border-dashed border-border py-3 text-center text-[11px] text-muted">
          空，从下方添加步骤
        </p>
      )}
      {steps.map((step, i) => {
        const pathStr = basePath ? `${basePath}-${i}` : String(i);
        return (
          <StepCard
            key={step[STEP_KEY] ?? i}
            step={step}
            index={i}
            total={steps.length}
            depth={depth}
            pathStr={pathStr}
            botPos={botPos}
            activePath={activePath}
            errorPath={errorPath}
            onField={(k, v) => update(i, k, v)}
            onPatch={(patch) => patchStep(i, patch)}
            onDuplicate={() => duplicate(i)}
            onMove={(d) => move(i, d)}
            onInsert={(doType) => add(doType, i + 1)}
            onDelete={() => del(i)}
          />
        );
      })}
      <StepPicker onPick={(d) => add(d)} label="+ 添加步骤…" />
    </div>
  );
}

type PickerTab = "common" | "all" | "advanced" | StepCategory;

function StepPicker({
  onPick,
  label,
  defaultOpen = false,
  onCancel,
}: {
  onPick: (doType: string) => void;
  label: string;
  defaultOpen?: boolean;
  onCancel?: () => void;
}) {
  const [expanded, setExpanded] = useState(defaultOpen);
  const [tab, setTab] = useState<PickerTab>("common");
  const [query, setQuery] = useState("");

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="flex h-8 w-full items-center justify-center gap-1 rounded-lg border border-dashed border-border bg-surface px-2 text-xs text-muted transition-colors hover:border-accent/60 hover:text-fg"
      >
        <Plus className="h-3.5 w-3.5" /> {label.replace(/^\+\s*/, "")}
      </button>
    );
  }

  const q = query.trim().toLowerCase();
  const filtered = STEP_TYPES.filter((t) => {
    if (q) {
      return t.label.toLowerCase().includes(q) || t.do.toLowerCase().includes(q);
    }
    if (tab === "all") return true;
    if (tab === "common") return !t.advanced;
    if (tab === "advanced") return !!t.advanced;
    return t.category === tab;
  });

  const tabs: { id: PickerTab; label: string }[] = [
    { id: "common", label: "常用" },
    ...STEP_CATEGORIES,
    { id: "advanced", label: "高级" },
    { id: "all", label: "全部" },
  ];

  return (
    <div className="space-y-2 rounded-lg border border-accent/40 bg-surface p-2.5 shadow-sm">
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索动作名或英文标识（如 click / 传送 / mod）"
            className="h-8 pl-8 text-xs"
            autoFocus
          />
        </div>
        <button
          type="button"
          onClick={() => {
            setQuery("");
            if (onCancel) onCancel();
            else setExpanded(false);
          }}
          className="rounded-md px-2 py-1 text-[11px] text-muted hover:bg-surface-2 hover:text-fg"
        >
          收起
        </button>
      </div>

      {!q && (
        <div className="flex flex-wrap gap-1">
          {tabs.map((tb) => (
            <button
              type="button"
              key={tb.id}
              onClick={() => setTab(tb.id)}
              className={cn(
                "rounded-md px-2 py-0.5 text-[11px] transition-colors",
                tab === tb.id ? "bg-accent text-accent-fg" : "bg-surface-2 text-muted hover:text-fg",
              )}
            >
              {tb.label}
            </button>
          ))}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="py-2 text-center text-[11px] text-muted">没有匹配的动作</div>
      ) : (
        <div className="grid max-h-48 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
          {filtered.map((t) => (
            <button
              type="button"
              key={t.do}
              onClick={() => {
                onPick(t.do);
                setQuery("");
                setExpanded(false);
              }}
              className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-surface-2/40 px-2.5 py-1.5 text-left text-xs transition-colors hover:border-accent/60 hover:bg-accent/10"
            >
              <span className="truncate font-medium">{t.label}</span>
              <code className="shrink-0 text-[10px] text-muted">{t.do}</code>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function StepCard({
  step,
  index,
  total,
  depth,
  pathStr,
  botPos,
  activePath,
  errorPath,
  onField,
  onPatch,
  onDuplicate,
  onMove,
  onInsert,
  onDelete,
}: {
  step: any;
  index: number;
  total: number;
  depth: number;
  pathStr: string;
  botPos: { x: number; y: number; z: number } | null;
  activePath?: string;
  errorPath?: string;
  onField: (k: string, v: any) => void;
  onPatch: (patch: Record<string, any>) => void;
  onDuplicate: () => void;
  onMove: (d: number) => void;
  onInsert: (doType: string) => void;
  onDelete: () => void;
}) {
  const def = STEP_MAP[step.do];
  const description = def?.describe?.(step);
  const [insertOpen, setInsertOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [optsOpen, setOptsOpen] = useState(() => !!(step.cond || step.retry || step.retryDelay));

  const isDisabled = step.disabled === true;
  const isError = !!errorPath && errorPath === pathStr;
  const isActive = !isError && !!activePath && activePath === pathStr;
  const isRisky = !isDisabled && RISKY_SET.has(String(step.do || ""));
  const hasContainers = !!def?.containers?.length;
  const nestedCount = hasContainers ? countNestedSteps(step) : 0;

  return (
    <div
      className={cn(
        "rounded-lg border p-2.5 transition-colors",
        isError
          ? "border-danger bg-danger/5"
          : isActive
            ? "border-accent bg-accent/5 ring-1 ring-accent/40"
            : depth > 0
              ? "border-border bg-surface-2/20"
              : "border-border bg-surface-2/40",
        isDisabled && "opacity-60",
      )}
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1">
        <div className="flex min-w-0 items-center gap-1.5">
          {hasContainers && (
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              className="rounded p-0.5 text-muted hover:bg-surface-2 hover:text-fg"
              title={collapsed ? "展开子步骤" : "折叠子步骤"}
            >
              {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>
          )}
          <span className={cn("truncate text-xs font-semibold", isDisabled && "line-through")}>
            {index + 1}. {description?.label ?? def?.label ?? `高级：${step.do}`}
          </span>
          {isDisabled && <Badge tone="neutral">已禁用</Badge>}
          {isActive && <Badge tone="accent">执行中</Badge>}
          {isError && <Badge tone="danger">出错</Badge>}
          {isRisky && <Badge tone="warning">含风险</Badge>}
          {hasContainers && collapsed && (
            <span className="text-[10px] text-muted">（已折叠 {nestedCount} 步）</span>
          )}
        </div>
        <div className="flex shrink-0 gap-0.5">
          <IconBtn
            onClick={() => onField("disabled", isDisabled ? undefined : true)}
            title={isDisabled ? "启用此步" : "临时禁用此步"}
          >
            {isDisabled ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </IconBtn>
          <IconBtn onClick={onDuplicate} title="复制此步">
            <Copy className="h-3.5 w-3.5" />
          </IconBtn>
          <IconBtn onClick={() => onMove(-1)} disabled={index === 0} title="上移">
            <ArrowUp className="h-3.5 w-3.5" />
          </IconBtn>
          <IconBtn onClick={() => onMove(1)} disabled={index === total - 1} title="下移">
            <ArrowDown className="h-3.5 w-3.5" />
          </IconBtn>
          <IconBtn onClick={() => setInsertOpen((v) => !v)} title="在此步骤下方插入">
            <Plus className={cn("h-3.5 w-3.5", insertOpen && "text-accent")} />
          </IconBtn>
          <IconBtn onClick={() => setOptsOpen((v) => !v)} title="单步条件守卫 / 失败重试选项">
            <SlidersHorizontal
              className={cn("h-3.5 w-3.5", (optsOpen || step.cond || step.retry) && "text-accent")}
            />
          </IconBtn>
          <IconBtn onClick={onDelete} title="删除">
            <Trash2 className="h-3.5 w-3.5 text-danger" />
          </IconBtn>
        </div>
      </div>

      {insertOpen && (
        <div className="mb-2">
          <StepPicker
            defaultOpen
            onCancel={() => setInsertOpen(false)}
            onPick={(d) => {
              onInsert(d);
              setInsertOpen(false);
            }}
            label="+ 在此下方插入步骤…"
          />
        </div>
      )}

      {optsOpen && (
        <div className="mb-2 grid grid-cols-1 gap-2 rounded-md border border-border/60 bg-surface p-2 sm:grid-cols-3">
          <label className="block sm:col-span-1">
            <span className="mb-0.5 block text-[10px] text-muted">前置条件 cond（可选）</span>
            <Input
              className="h-7 text-[11px]"
              value={String(step.cond ?? "")}
              placeholder="如 gui_open"
              onChange={(e) => onField("cond", e.target.value || undefined)}
            />
          </label>
          <label className="block">
            <span className="mb-0.5 block text-[10px] text-muted">失败重试次数</span>
            <Input
              className="h-7 text-[11px]"
              type="number"
              min={0}
              value={step.retry === undefined ? "" : String(step.retry)}
              placeholder="0"
              onChange={(e) => {
                const raw = e.target.value;
                if (raw === "") {
                  onField("retry", undefined);
                  return;
                }
                const n = Number(raw);
                onField("retry", Number.isFinite(n) && String(n) === raw ? n : raw);
              }}
            />
          </label>
          <label className="block">
            <span className="mb-0.5 block text-[10px] text-muted">重试间隔（秒）</span>
            <Input
              className="h-7 text-[11px]"
              type="number"
              min={0}
              step={0.5}
              value={step.retryDelay === undefined ? "" : String(step.retryDelay)}
              placeholder="1"
              onChange={(e) => {
                const raw = e.target.value;
                if (raw === "") {
                  onField("retryDelay", undefined);
                  return;
                }
                const n = Number(raw);
                onField("retryDelay", Number.isFinite(n) && String(n) === raw ? n : raw);
              }}
            />
          </label>
        </div>
      )}

      {def ? (
        <>
          {description ? <p className="break-words text-xs text-muted">{description.detail}</p> : null}
          {def.coordPicker && botPos && (
            <div className="mb-1.5 flex justify-end">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px]"
                onClick={() =>
                  onPatch({
                    x: Math.floor(botPos.x),
                    y: Math.floor(botPos.y),
                    z: Math.floor(botPos.z),
                  })
                }
              >
                <Crosshair className="h-3 w-3 text-accent" /> 填当前坐标
              </Button>
            </div>
          )}

          {def.fields.length > 0 && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {def.fields.map((f: StepFieldDef) =>
                f.type === "bool" ? (
                  <label key={f.k} className="flex items-center gap-2 rounded-md px-1 py-1.5">
                    <input
                      type="checkbox"
                      checked={!!step[f.k]}
                      onChange={(e) => onField(f.k, f.optional && !e.target.checked ? undefined : e.target.checked)}
                      className="h-4 w-4 accent-accent"
                    />
                    <span className="text-xs text-fg">{f.label}</span>
                  </label>
                ) : f.type === "select" ? (
                  <label key={f.k} className="block">
                    <span className="mb-1 block text-[10px] text-muted">{f.label}</span>
                    <select
                      value={String(step[f.k] ?? f.options?.[0]?.value ?? "")}
                      onChange={(e) => {
                        const opt = f.options?.find((o) => String(o.value) === e.target.value);
                        onField(f.k, opt ? opt.value : e.target.value);
                      }}
                      className="h-8 w-full rounded-lg border border-border bg-surface px-2 text-xs outline-none focus:ring-2 focus:ring-accent/50"
                    >
                      {f.options?.map((o) => (
                        <option key={String(o.value)} value={String(o.value)}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <label key={f.k} className="block">
                    <span className="mb-1 block text-[10px] text-muted">{f.label}</span>
                    <Input
                      className="h-8 text-xs"
                      type={f.type === "number" ? "number" : "text"}
                      list={listIdFor(f.picker, f.k)}
                      placeholder={f.placeholder}
                      value={step[f.k] === undefined ? "" : String(step[f.k])}
                      onChange={(e) => {
                        if (f.type !== "number") {
                          const val = e.target.value;
                          onField(f.k, f.optional && val === "" ? undefined : val);
                          return;
                        }
                        const raw = e.target.value;
                        if (raw === "" && f.optional) {
                          onField(f.k, undefined);
                          return;
                        }
                        const n = Number(raw);
                        onField(f.k, raw !== "" && Number.isFinite(n) && String(n) === raw ? n : raw);
                      }}
                    />
                  </label>
                ),
              )}
            </div>
          )}
          {!collapsed &&
            def.containers?.map((c) => (
              <div key={c.key} className="mt-2 border-l-2 border-accent/40 pl-2.5">
                <div className="mb-1 text-[10px] font-medium text-muted">{c.label}</div>
                <StepList
                  steps={Array.isArray(step[c.key]) ? step[c.key] : []}
                  onChange={(sub) => onField(c.key, sub)}
                  depth={depth + 1}
                  basePath={`${pathStr}-${c.key}`}
                  botPos={botPos}
                  activePath={activePath}
                  errorPath={errorPath}
                />
              </div>
            ))}
        </>
      ) : (
        <pre className="overflow-x-auto rounded bg-surface-2 p-2 text-[10px] text-muted">
          {JSON.stringify(stripKeys([step])[0])}（请用 JSON 模式编辑）
        </pre>
      )}
    </div>
  );
}

function IconBtn({
  onClick,
  disabled,
  title,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="rounded-md p-1 text-muted transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-30"
    >
      {children}
    </button>
  );
}
