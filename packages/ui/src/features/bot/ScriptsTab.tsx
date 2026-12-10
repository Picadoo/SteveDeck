import { useEffect, useMemo, useState, type ChangeEvent } from "react";
import {
  Activity,
  AlertCircle,
  Braces,
  ChevronDown,
  CircleDot,
  Copy,
  Download,
  Folder,
  LayoutTemplate,
  Package,
  Pencil,
  Play,
  Plus,
  Repeat,
  ScrollText,
  Search,
  Square,
  Trash2,
  Upload,
} from "lucide-react";
import { Badge, Button, Card, Input, Switch } from "@/components/ui/primitives";
import Modal from "@/components/ui/Modal";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { cmd } from "@/lib/engine";
import { eqJson, memoBotTab } from "@/lib/memoBotTab";
import { usePoll } from "@/lib/usePoll";
import { useStore } from "@/store/useStore";
import { type BotScript, type BotSummary, type ScriptSummary, validateBotScript } from "@mcbot/protocol";
import CustomJsPanel from "./CustomJsPanel";
import ScriptEditor from "./ScriptEditor";
import { SCRIPT_TEMPLATES } from "./scriptTemplates";
import { TRIGGER_TYPES } from "./stepDefs";

function fmtClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function uniqueCopyName(base: string, existing: string[]): string {
  const used = new Set(existing);
  const first = `${base} 副本`;
  if (!used.has(first) && first.length <= 80) return first;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base} 副本${i}`;
    if (!used.has(candidate) && candidate.length <= 80) return candidate;
  }
  return `${base.slice(0, 70)}_${Date.now().toString().slice(-4)}`;
}

function safePackId(host: string): string {
  const cleaned = host
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned ? `${cleaned}-scripts` : "workshop-pack";
}

function ScriptsTab({ bot }: { bot: BotSummary }) {
  const pushToast = useStore((s) => s.pushToast);
  const mergeScriptRuntime = useStore((s) => s.mergeScriptRuntime);
  const [mode, setMode] = useState<"visual" | "js">("visual");
  const [list, setList] = useState<ScriptSummary[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState("");
  const [traceOpen, setTraceOpen] = useState(false);
  const [editing, setEditing] = useState<{ open: boolean; initial: BotScript | null }>({
    open: false,
    initial: null,
  });
  const [tplOpen, setTplOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [packModal, setPackModal] = useState<{ open: boolean; json: string } | null>(null);
  const runtime = useStore((s) => s.scriptRuntime[bot.id]);
  // 录制态（轮询引擎 recording:status；录制中加快刷新步数）
  const [rec, setRec] = useState<{ active: boolean; count: number } | null>(null);

  // 切换机器人时探一次录制状态与运行轨迹（重进页面也能续上状态）
  useEffect(() => {
    if (!bot.online) {
      setRec(null);
      return;
    }
    let alive = true;
    cmd
      .moduleAction<{ active: boolean; count: number }>(bot.id, "recording", "status")
      .then((r) => {
        if (alive && r.ok && r.data) setRec({ active: !!r.data.active, count: r.data.count || 0 });
      });
    cmd.script.trace(bot.id).then((r) => {
      if (!alive || !r.ok || !r.data) return;
      const snap = r.data;
      if (snap.name || snap.trace?.length || snap.error) {
        mergeScriptRuntime(bot.id, {
          name: snap.name || undefined,
          status: snap.status,
          path: snap.path,
          action: snap.action,
          loopIter: snap.loopIter,
          error: snap.error ?? null,
          vars: snap.vars,
          trace: Array.isArray(snap.trace) ? snap.trace : [],
        });
      }
    });
    return () => {
      alive = false;
    };
  }, [bot.id, bot.online, mergeScriptRuntime]);

  // 录制中：每 1.5s 刷新步数。页面切后台自动暂停
  usePoll(
    async (alive) => {
      const r = await cmd.moduleAction<{ active: boolean; count: number }>(bot.id, "recording", "status");
      if (alive() && r.ok && r.data) setRec({ active: !!r.data.active, count: r.data.count || 0 });
    },
    1500,
    { enabled: !!rec?.active, deps: [rec?.active, bot.id] },
  );

  async function startRec() {
    const r = await cmd.moduleAction(bot.id, "recording", "start");
    if (r.ok) {
      setRec({ active: true, count: 0 });
      pushToast("开始录制 — 去各页操作（走、用物品、点菜单、交互NPC、踩点），回来停止", "success");
    } else pushToast(r.error || "无法开始录制", "error");
  }

  async function stopRec() {
    const r = await cmd.moduleAction<{ steps: unknown[]; count: number }>(bot.id, "recording", "stop");
    setRec({ active: false, count: 0 });
    if (!r.ok) {
      pushToast(r.error || "停止录制失败", "error");
      return;
    }
    const steps = (Array.isArray(r.data?.steps) ? r.data!.steps : []) as BotScript["steps"];
    if (!steps.length) {
      pushToast("没录到任何操作", "info");
      return;
    }
    const draft = {
      name: `录制 ${fmtClock(Date.now()).slice(0, 5)}`,
      steps,
      trigger: { type: "manual" },
      server: bot.host,
      category: "录制",
    } as BotScript;
    setMode("visual");
    setEditing({ open: true, initial: draft });
    pushToast(`录制完成 ${steps.length} 步 — 可在编辑器中点击「清洗录制」优化`, "success");
  }

  async function refresh() {
    const r = await cmd.script.list(bot.id);
    if (r.ok && Array.isArray(r.data)) setList(r.data);
  }
  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id, bot.modules.script]);

  function openNew() {
    setEditing({ open: true, initial: null });
  }
  async function openEdit(name: string) {
    const r = await cmd.script.detail(name);
    if (!r.ok || !r.data) {
      pushToast(r.error || `打开「${name}」失败`, "error");
      return;
    }
    setEditing({ open: true, initial: r.data as BotScript });
  }
  async function duplicateScript(name: string) {
    const r = await cmd.script.detail(name);
    if (!r.ok || !r.data) {
      pushToast(r.error || `读取「${name}」失败`, "error");
      return;
    }
    const cloned = JSON.parse(JSON.stringify(r.data)) as BotScript;
    cloned.name = uniqueCopyName(cloned.name || name, list.map((x) => x.name));
    setEditing({ open: true, initial: cloned });
  }
  async function copyScriptJson(name: string) {
    const r = await cmd.script.detail(name);
    if (!r.ok || !r.data) {
      pushToast(r.error || `读取「${name}」失败`, "error");
      return;
    }
    if (await copyText(JSON.stringify(r.data, null, 2))) {
      pushToast(`已复制「${name}」JSON`, "success");
    } else {
      pushToast("复制失败", "error");
    }
  }
  async function toggleEnabled(name: string, nextEnabled: boolean) {
    const r = await cmd.script.toggle(bot.id, name, nextEnabled);
    if (r.ok) {
      pushToast(nextEnabled ? `已启用「${name}」自动触发` : `已暂停「${name}」自动触发`, "success");
      refresh();
    } else {
      pushToast(r.error || "切换失败", "error");
    }
  }
  async function handleSave(script: BotScript) {
    const r = await cmd.script.save(script);
    if (r.ok) {
      setEditing({ open: false, initial: null });
      pushToast("脚本已保存", "success");
      refresh();
    } else {
      pushToast(r.error || "保存失败", "error");
    }
  }
  async function run(name: string) {
    const r = await cmd.script.start(bot.id, name);
    if (!r.ok) pushToast(r.error || "运行失败", "error");
    else refresh();
  }
  async function stop() {
    await cmd.script.stop(bot.id);
    refresh();
  }
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  async function remove(name: string) {
    const r = await cmd.script.remove(name);
    pushToast(r.ok ? "脚本已删除" : (r.error || "删除失败"), r.ok ? "success" : "error");
    refresh();
  }

  // 导入 JSON 解析与实时校验
  const importCheck = useMemo(() => {
    const raw = importText.trim();
    if (!raw) return null;
    try {
      let obj = JSON.parse(raw);
      if (obj && !obj.steps && obj.script?.steps) obj = obj.script;
      const res = validateBotScript(obj, {
        knownLocations: (bot.savedLocations || []).map((l) => l.name),
        knownScripts: list.map((x) => x.name),
      });
      return { parseErr: null as string | null, script: obj as BotScript, res };
    } catch (e: any) {
      return { parseErr: `JSON 解析失败：${e?.message ?? e}`, script: null, res: null };
    }
  }, [importText, bot.savedLocations, list]);

  function onImportFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") setImportText(reader.result);
    };
    reader.readAsText(file, "utf8");
    e.target.value = "";
  }

  async function saveImported(editFirst: boolean) {
    if (!importCheck || importCheck.parseErr || !importCheck.script) return;
    if (!importCheck.res?.ok) {
      pushToast("脚本存在错误项，请先进入编辑器修正后再保存", "info");
      if (!editFirst) return;
    }
    const candidate = importCheck.script;
    if (editFirst) {
      setImportOpen(false);
      setImportText("");
      setEditing({ open: true, initial: candidate });
      return;
    }
    const r = await cmd.script.save(candidate);
    if (r.ok) {
      setImportOpen(false);
      setImportText("");
      pushToast(`已导入脚本「${candidate.name}」`, "success");
      refresh();
    } else {
      pushToast(r.error || "导入失败", "error");
    }
  }

  async function exportRulePack() {
    if (shown.length === 0) {
      pushToast("当前列表没有可导出的脚本", "info");
      return;
    }
    const details = await Promise.all(shown.map((s) => cmd.script.detail(s.name)));
    const loaded = details.filter((r) => r.ok && r.data).map((r) => r.data as BotScript);
    if (loaded.length === 0) {
      pushToast("读取脚本详情失败", "error");
      return;
    }
    const scripts = loaded.filter((sc) => Array.isArray(sc.steps) && sc.steps.length > 0).slice(0, 30);
    if (scripts.length === 0) {
      pushToast("当前脚本均为空步骤（0 步），无法打包为规则包", "info");
      return;
    }
    const pack = {
      schemaVersion: 1,
      id: safePackId(bot.host || ""),
      name: `${bot.note || bot.host || "SteveDeck"} 脚本合集`,
      description: `从脚本工坊导出的 ${scripts.length} 个脚本`,
      ...(bot.host ? { matchHost: [bot.host] } : {}),
      scripts,
    };
    const jsonStr = JSON.stringify(pack, null, 2);
    setPackModal({ open: true, json: jsonStr });
  }

  // 按服务器与关键词过滤
  const q = query.trim().toLowerCase();
  const shown = useMemo(() => {
    return list.filter((sc) => {
      if (!showAll && sc.server && sc.server !== bot.host) return false;
      if (!q) return true;
      return (
        sc.name.toLowerCase().includes(q) ||
        (sc.category || "").toLowerCase().includes(q) ||
        (sc.description || "").toLowerCase().includes(q)
      );
    });
  }, [list, showAll, bot.host, q]);

  const allCats = useMemo(
    () => [...new Set(list.map((s) => s.category).filter((c): c is string => !!c && !!c.trim()))],
    [list],
  );
  const grouped = shown.some((s) => s.category?.trim());
  const groups = useMemo(() => {
    const m = new Map<string, ScriptSummary[]>();
    for (const sc of shown) {
      const c = sc.category?.trim() || "未分类";
      const arr = m.get(c);
      if (arr) arr.push(sc);
      else m.set(c, [sc]);
    }
    return [...m.entries()].sort((a, b) =>
      a[0] === "未分类" ? 1 : b[0] === "未分类" ? -1 : a[0].localeCompare(b[0], "zh"),
    );
  }, [shown]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggleCat = (c: string) =>
    setCollapsed((prev) => {
      const n = new Set(prev);
      if (n.has(c)) n.delete(c);
      else n.add(c);
      return n;
    });

  const trace = runtime?.trace ?? [];
  const canEditFailed = !!runtime?.error && !!runtime.name && list.some((x) => x.name === runtime.name);

  const renderCard = (s: ScriptSummary) => {
    const isAuto = !!s.trigger?.type && s.trigger.type !== "manual";
    const isEnabled = s.enabled !== false;
    return (
      <Card key={s.name} className={cn("flex items-center justify-between gap-2 p-3", !isEnabled && "opacity-75")}>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-medium">{s.name}</span>
            {s.loop && (
              <Badge tone="neutral">
                <Repeat className="h-3 w-3" /> 循环{s.loopDelay ? ` · ${s.loopDelay}s` : ""}
              </Badge>
            )}
            {s.running && <Badge tone="success">运行中</Badge>}
            {isAuto && !isEnabled && <Badge tone="warning">已暂停</Badge>}
            {!s.server ? (
              <Badge tone="neutral">通用</Badge>
            ) : s.server !== bot.host ? (
              <Badge tone="warning">{s.server}</Badge>
            ) : null}
          </div>
          <div className="text-[11px] text-muted">
            触发：{TRIGGER_TYPES.find((t) => t.type === (s.trigger?.type ?? "manual"))?.label ?? s.trigger?.type ?? "手动触发"} · {s.stepCount} 步
          </div>
          {s.description && <div className="mt-0.5 truncate text-[11px] text-muted/80">{s.description}</div>}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isAuto && (
            <div className="mr-1 flex items-center" title={isEnabled ? "暂停自动触发" : "启用自动触发"}>
              <Switch checked={isEnabled} onChange={(v) => toggleEnabled(s.name, v)} />
            </div>
          )}
          {s.running ? (
            <Button type="button" size="sm" variant="secondary" onClick={stop}>
              <Square className="h-3.5 w-3.5" /> 停止
            </Button>
          ) : (
            <Button type="button" size="sm" variant="secondary" disabled={!bot.online} onClick={() => run(s.name)}>
              <Play className="h-3.5 w-3.5" /> 运行
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" onClick={() => openEdit(s.name)} title="编辑">
            <Pencil className="h-3.5 w-3.5" />
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => duplicateScript(s.name)} title="复制为新脚本">
            <Copy className="h-3.5 w-3.5" />
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => copyScriptJson(s.name)} title="复制脚本 JSON">
            <Braces className="h-3.5 w-3.5" />
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDelete(s.name)} title="删除">
            <Trash2 className="h-3.5 w-3.5 text-danger" />
          </Button>
        </div>
      </Card>
    );
  };

  return (
    <div className="space-y-3">
      {/* 脚本运行状态 + 执行轨迹（支持异常直接定位到编辑器） */}
      {runtime &&
        (runtime.status === "running" ||
          runtime.error ||
          trace.length > 0 ||
          (runtime.vars && Object.keys(runtime.vars).length > 0)) && (
          <Card className="space-y-1.5 p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium">
                {runtime.status === "running" ? (
                  <>
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-success" />
                    运行中{runtime.name ? `：${runtime.name}` : ""}
                  </>
                ) : (
                  <>
                    <Activity className="h-3.5 w-3.5 text-muted" />
                    运行状态{runtime.name ? `：${runtime.name}` : ""}
                  </>
                )}
              </span>
              <div className="flex items-center gap-2">
                {typeof runtime.loopIter === "number" && runtime.loopIter > 0 && (
                  <span className="text-muted">第 {runtime.loopIter} 轮</span>
                )}
                {trace.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const next = !traceOpen;
                      setTraceOpen(next);
                      if (next && bot.online) {
                        cmd.script.trace(bot.id).then((r) => {
                          if (r.ok && r.data?.trace) {
                            mergeScriptRuntime(bot.id, { trace: r.data.trace });
                          }
                        });
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted hover:bg-surface-2 hover:text-fg"
                  >
                    轨迹 {trace.length}
                    <ChevronDown className={cn("h-3 w-3 transition-transform", traceOpen && "rotate-180")} />
                  </button>
                )}
              </div>
            </div>
            {runtime.action && (
              <div className="text-muted">
                当前：<span className="text-fg">{runtime.action}</span>
                {runtime.path ? <span className="text-muted/60"> @ {runtime.path}</span> : null}
              </div>
            )}
            {runtime.error && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded bg-danger/10 px-2 py-1 text-danger">
                <div className="flex items-start gap-1">
                  <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
                  <span>
                    {runtime.error.action && runtime.error.action !== "-" ? `[${runtime.error.action}] ` : ""}
                    {runtime.error.message}
                    <span className="ml-1 text-danger/60">{runtime.error.time}</span>
                  </span>
                </div>
                {canEditFailed && runtime.name && (
                  <button
                    type="button"
                    onClick={() => openEdit(runtime.name!)}
                    className="rounded bg-danger/15 px-1.5 py-0.5 text-[11px] font-medium hover:bg-danger/25"
                  >
                    编辑定位
                  </button>
                )}
              </div>
            )}
            {runtime.vars && Object.keys(runtime.vars).length > 0 && (
              <div className="flex flex-wrap gap-1 pt-0.5">
                {Object.entries(runtime.vars).map(([k, v]) => (
                  <span key={k} className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px]">
                    {k}=<span className="text-accent">{String(v)}</span>
                  </span>
                ))}
              </div>
            )}
            {traceOpen && trace.length > 0 && (
              <div className="max-h-36 space-y-0.5 overflow-y-auto rounded bg-surface-2/60 p-2 font-mono text-[11px]">
                {trace
                  .slice()
                  .reverse()
                  .map((tr, idx) => (
                    <div
                      // biome-ignore lint/suspicious/noArrayIndexKey: 反向快照条目时间戳可同一毫秒重复
                      key={`${tr.at}-${tr.path}-${idx}`}
                      className={cn(
                        "flex items-center justify-between gap-2",
                        tr.status === "error" ? "text-danger" : "text-fg/80",
                      )}
                    >
                      <span className="truncate">
                        <span className="text-muted">[{tr.path}]</span> {tr.action}
                        {tr.detail ? ` — ${tr.detail}` : ""}
                      </span>
                      <span className="shrink-0 text-[10px] text-muted">{fmtClock(tr.at)}</span>
                    </div>
                  ))}
              </div>
            )}
          </Card>
        )}

      {/* 录制态红条：录制中常驻，随处可停止 */}
      {rec?.active && (
        <Card className="flex items-center justify-between gap-2 border-danger/40 bg-danger/10 p-3">
          <span className="flex items-center gap-2 text-sm font-medium text-danger">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-danger opacity-75" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-danger" />
            </span>
            正在录制… 已记录 {rec.count} 步
          </span>
          <Button type="button" size="sm" variant="secondary" onClick={stopRec}>
            <Square className="h-3.5 w-3.5" /> 停止并保存
          </Button>
        </Card>
      )}

      <div className="flex gap-1 rounded-lg bg-surface-2 p-1 text-sm">
        <button
          type="button"
          onClick={() => setMode("visual")}
          className={cn(
            "flex-1 rounded-md px-3 py-1.5 transition-colors",
            mode === "visual" ? "bg-surface font-medium text-fg shadow-sm" : "text-muted",
          )}
        >
          积木脚本
        </button>
        <button
          type="button"
          onClick={() => setMode("js")}
          className={cn(
            "flex-1 rounded-md px-3 py-1.5 transition-colors",
            mode === "js" ? "bg-surface font-medium text-fg shadow-sm" : "text-muted",
          )}
        >
          自定义 JS
        </button>
      </div>

      {mode === "js" ? (
        <CustomJsPanel bot={bot} />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex shrink-0 overflow-hidden rounded-lg border border-border text-[11px]">
                {([["本服", false], ["全部", true]] as const).map(([lbl, v]) => (
                  <button
                    type="button"
                    key={lbl}
                    onClick={() => setShowAll(v)}
                    className={cn(
                      "px-2.5 py-1 transition-colors",
                      showAll === v ? "bg-accent/15 text-accent" : "text-muted hover:text-fg",
                    )}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="筛选脚本…"
                  className="h-8 w-36 pl-8 text-xs sm:w-48"
                />
              </div>
            </div>

            <div className="flex flex-wrap shrink-0 gap-1.5">
              {!rec?.active && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={!bot.online}
                  onClick={startRec}
                  title="录制你的操作，一键生成脚本"
                >
                  <CircleDot className="h-3.5 w-3.5 text-danger" /> 录制
                </Button>
              )}
              <Button type="button" size="sm" variant="secondary" onClick={() => setTplOpen(true)} title="从常见场景模板创建">
                <LayoutTemplate className="h-3.5 w-3.5" /> 模板
              </Button>
              <Button type="button" size="sm" variant="secondary" onClick={() => setImportOpen(true)} title="粘贴或上传脚本 JSON 导入">
                <Upload className="h-3.5 w-3.5" /> 导入
              </Button>
              <Button type="button" size="sm" variant="secondary" onClick={exportRulePack} title="把当前显示的脚本打包为规则包 JSON">
                <Package className="h-3.5 w-3.5" /> 打包
              </Button>
              <Button type="button" size="sm" variant="primary" onClick={openNew}>
                <Plus className="h-3.5 w-3.5" /> 新建脚本
              </Button>
            </div>
          </div>

          {shown.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-10 text-center text-muted">
              <ScrollText className="mb-2 h-8 w-8 opacity-40" />
              <p className="text-sm">
                {q ? "没有匹配的脚本" : list.length > 0 ? "本服务器没有脚本" : "还没有脚本，点击「新建脚本」"}
              </p>
              {!q && !showAll && list.length > shown.length && (
                <button type="button" onClick={() => setShowAll(true)} className="mt-1 text-xs text-accent">
                  查看全部 {list.length} 个 →
                </button>
              )}
            </div>
          ) : grouped ? (
            <div className="space-y-2.5">
              {groups.map(([cat, items]) => {
                const isCol = collapsed.has(cat);
                return (
                  <div key={cat}>
                    <button
                      type="button"
                      onClick={() => toggleCat(cat)}
                      className="flex w-full items-center gap-1.5 px-1 py-1 text-xs font-semibold text-muted hover:text-fg"
                    >
                      <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", isCol && "-rotate-90")} />
                      <Folder className="h-3.5 w-3.5 text-accent" />
                      {cat}
                      <span className="font-normal text-muted/60">{items.length}</span>
                    </button>
                    {!isCol && <div className="mt-1 space-y-2">{items.map(renderCard)}</div>}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="space-y-2">{shown.map(renderCard)}</div>
          )}

          <ScriptEditor
            open={editing.open}
            initial={editing.initial}
            botId={bot.id}
            categories={allCats}
            scriptNames={list.map((s) => s.name)}
            onClose={() => setEditing({ open: false, initial: null })}
            onSave={handleSave}
          />

          {/* 模板库 */}
          <Modal open={tplOpen} onClose={() => setTplOpen(false)} title="脚本模板" size="lg">
            <div className="space-y-2">
              <p className="text-xs text-muted">选一个常见场景，进编辑器把关键词/地点名改成你服务器的，保存即可用。</p>
              {SCRIPT_TEMPLATES.map((t) => (
                <button
                  type="button"
                  key={t.key}
                  onClick={() => {
                    setTplOpen(false);
                    setEditing({ open: true, initial: JSON.parse(JSON.stringify(t.script)) as BotScript });
                  }}
                  className="block w-full rounded-lg border border-border bg-surface-2/40 p-3 text-left transition-colors hover:border-accent/50 hover:bg-surface-2"
                >
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">{t.name}</span>
                    <span className="text-[10px] text-muted">
                      {TRIGGER_TYPES.find((tt) => tt.type === t.script.trigger?.type)?.label ?? "手动触发"}
                      {" · "}
                      {t.script.steps.length} 步{t.script.loop ? " · 循环" : ""}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted">{t.desc}</p>
                </button>
              ))}
            </div>
          </Modal>

          {/* 导入 JSON 弹窗 */}
          <Modal
            open={importOpen}
            onClose={() => setImportOpen(false)}
            title="导入脚本 JSON"
            size="lg"
            footer={
              <>
                <Button type="button" variant="ghost" onClick={() => setImportOpen(false)}>
                  取消
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!importCheck || !!importCheck.parseErr || !importCheck.script}
                  onClick={() => saveImported(true)}
                >
                  进编辑器调整
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  disabled={!importCheck || !!importCheck.parseErr || !importCheck.res?.ok}
                  onClick={() => saveImported(false)}
                >
                  直接保存
                </Button>
              </>
            }
          >
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
                <span>粘贴别人分享或 AI 生成的脚本 JSON，支持导入 .json 文件：</span>
                <label className="cursor-pointer rounded-md border border-border bg-surface-2 px-2.5 py-1 text-fg hover:border-accent/60">
                  选择 .json 文件
                  <input type="file" accept=".json,application/json" onChange={onImportFile} className="hidden" />
                </label>
              </div>
              <textarea
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                rows={9}
                spellCheck={false}
                placeholder='{"name":"示例脚本","trigger":{"type":"manual"},"steps":[{"do":"chat","msg":"hi"}]}'
                className="w-full rounded-lg border border-border bg-surface-2/50 p-3 font-mono text-xs outline-none focus:ring-2 focus:ring-accent/50"
              />
              {importCheck && (
                <div className="space-y-1 text-xs">
                  {importCheck.parseErr ? (
                    <div className="rounded bg-danger/10 px-2.5 py-1.5 text-danger">{importCheck.parseErr}</div>
                  ) : importCheck.res ? (
                    <div
                      className={cn(
                        "rounded px-2.5 py-1.5",
                        importCheck.res.ok ? "bg-success/10 text-success" : "bg-danger/10 text-danger",
                      )}
                    >
                      {importCheck.res.ok
                        ? `校验通过：共 ${importCheck.res.stepCount} 步${
                            importCheck.res.issues.length ? `（${importCheck.res.issues.length} 条提示）` : ""
                          }`
                        : `发现 ${importCheck.res.issues.filter((i) => i.severity === "error").length} 个错误，建议进编辑器修改`}
                    </div>
                  ) : null}
                  {importCheck.res?.issues.slice(0, 6).map((iss, idx) => (
                    <div
                      // biome-ignore lint/suspicious/noArrayIndexKey: 校验结果快照只读展示
                      key={`${iss.code}-${iss.path}-${idx}`}
                      className="text-[11px] text-muted"
                    >
                      [{iss.path}] {iss.message}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Modal>

          {/* 打包导出为规则包 */}
          <Modal
            open={!!packModal?.open}
            onClose={() => setPackModal(null)}
            title="导出为通用规则包 JSON"
            size="lg"
            footer={
              <>
                <Button type="button" variant="ghost" onClick={() => setPackModal(null)}>
                  关闭
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    if (!packModal) return;
                    const blob = new Blob([packModal.json], { type: "application/json" });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `${safePackId(bot.host || "")}.json`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                >
                  <Download className="h-3.5 w-3.5" /> 下载 .json
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  onClick={async () => {
                    if (!packModal) return;
                    if (await copyText(packModal.json)) pushToast("规则包 JSON 已复制，可在「模块 → 规则包」导入", "success");
                    else pushToast("复制失败", "error");
                  }}
                >
                  <Copy className="h-3.5 w-3.5" /> 复制规则包 JSON
                </Button>
              </>
            }
          >
            <div className="space-y-2">
              <p className="text-xs text-muted">
                已将当前展示的脚本打包为免构建规则包（RulePack），可直接分享或在「规则包」中导入：
              </p>
              <pre className="max-h-72 overflow-auto rounded-lg bg-surface-2/60 p-3 font-mono text-[11px] leading-relaxed">
                {packModal?.json || ""}
              </pre>
            </div>
          </Modal>

          <Modal
            open={!!confirmDelete}
            onClose={() => setConfirmDelete(null)}
            title="确认删除"
            size="sm"
            footer={
              <>
                <Button type="button" variant="secondary" onClick={() => setConfirmDelete(null)}>
                  取消
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  onClick={() => {
                    if (confirmDelete) remove(confirmDelete);
                    setConfirmDelete(null);
                  }}
                >
                  删除
                </Button>
              </>
            }
          >
            <p className="text-sm">确定要删除脚本「{confirmDelete}」吗？此操作不可撤销。</p>
          </Modal>
        </>
      )}
    </div>
  );
}

// 字段白名单 memo：脚本运行态走 scriptRuntime 独立订阅；bot 只关心这几个字段
export default memoBotTab(ScriptsTab, ["id", "online", "host", "note", ["savedLocations", eqJson], ["modules", eqJson]]);
