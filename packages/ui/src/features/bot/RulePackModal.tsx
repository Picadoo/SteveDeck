import { useEffect, useRef, useState } from "react";
import { Upload, Download, RefreshCw, Trash2, Pencil, Plus, Copy, Package, Sparkles } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Button, Badge } from "@/components/ui/primitives";
import { cmd } from "@/lib/engine";
import { useStore } from "@/store/useStore";
import { cn } from "@/lib/cn";
import type { RulePack, RulePackSummary } from "@mcbot/protocol";

const EXAMPLE_PACK: RulePack = {
  schemaVersion: 1,
  id: "rpg-example-pack",
  name: "通用 RPG 挂机规则包示例",
  description: "展示正则监听、多桶分类与单价估值、精简日志视图、联动指令/告警、快捷按钮及模组菜单配置。",
  matchHost: ["*.example.com"],
  monitorRules: [
    {
      id: "loot-items",
      label: "系统掉落",
      enabled: true,
      pattern: "\\[系统\\]\\s*获得物品\\s*\\[([^\\]]+)\\]\\s*x(\\d+)",
      keyGroup: 1,
      valueGroup: 2,
      numberMode: true,
      agg: "sum",
      persist: true,
    },
  ],
  classify: [
    {
      ruleId: "loot-items",
      defaultBucket: "other",
      defaultLabel: "其他",
      buckets: [
        { key: "shop", label: "购买", when: { windowTitleRegex: "商店|兑换" } },
        { key: "combat", label: "刷怪", when: { itemRegex: "灵魂|结晶|残片" } },
      ],
    },
  ],
  pricing: {
    unit: "金币",
    ruleId: "loot-items",
    prices: { 灵魂结晶: 5000, 稀有宝石: 120000 },
  },
  logViews: [
    {
      id: "loot-only",
      label: "收获",
      keepErrors: true,
      exclude: ["全服公告"],
      include: ["^\\[系统\\]\\s*获得物品\\s*\\[(.+?)\\]\\s*x(\\d+)"],
      rewrite: [{ match: "^\\[系统\\]\\s*获得物品\\s*\\[(.+?)\\]\\s*x(\\d+)", to: "[收获] $1 × $2" }],
      dedupe: true,
    },
  ],
  reactions: [
    {
      id: "low-supply-cmd",
      label: "缺少耗材自动补给",
      enabled: true,
      cooldownSec: 60,
      trigger: { type: "chat_regex", pattern: "背包已满|耗材不足" },
      action: { type: "cmd", command: "/sell all" },
    },
    {
      id: "idle-alert",
      label: "10分钟无产出告警",
      enabled: false,
      cooldownSec: 300,
      trigger: { type: "idle_zero", ruleId: "loot-items", minutes: 10 },
      action: { type: "notify", message: "{username} 超过 {minutes} 分钟未收到掉落回执" },
    },
  ],
  quickActions: [
    { id: "qa-home", label: "回挂机点", kind: "cmd", command: "/home" },
  ],
};

function countBadges(p: RulePackSummary): string[] {
  const out: string[] = [];
  if (p.counts.monitorRules) out.push(`监听 ${p.counts.monitorRules}`);
  if (p.counts.classify) out.push(`分桶 ${p.counts.classify}`);
  if (p.counts.prices) out.push(`单价 ${p.counts.prices}`);
  if (p.counts.logViews) out.push(`日志视图 ${p.counts.logViews}`);
  if (p.counts.reactions) out.push(`联动 ${p.counts.reactions}`);
  if (p.counts.scripts) out.push(`脚本 ${p.counts.scripts}`);
  if (p.counts.quickActions) out.push(`快捷 ${p.counts.quickActions}`);
  if (p.counts.hasModMenu) out.push("模组菜单");
  return out;
}

export default function RulePackModal({
  botId,
  open,
  onClose,
  onChanged,
}: {
  botId: string;
  open: boolean;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const pushToast = useStore((s) => s.pushToast);
  const fileRef = useRef<HTMLInputElement>(null);
  const [packs, setPacks] = useState<RulePackSummary[]>([]);
  const [activeIds, setActiveIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [editorText, setEditorText] = useState<string | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function refreshList() {
    setLoading(true);
    const r = await cmd.rulePack.list(botId);
    setLoading(false);
    if (r.ok && r.data) {
      setPacks(r.data.packs);
      setActiveIds(r.data.activeIds);
    } else {
      pushToast(r.error || "规则包列表加载失败", "error");
    }
  }

  useEffect(() => {
    if (open) {
      setEditorText(null);
      setEditorError(null);
      void refreshList();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, botId]);

  async function handleReloadDir() {
    const r = await cmd.rulePack.reload(botId);
    if (r.ok && r.data) {
      setPacks(r.data.packs);
      setActiveIds(r.data.activeIds);
      onChanged?.();
      pushToast(`已重扫规则包（共 ${r.data.packs.length} 个）`, "success");
    } else {
      pushToast(r.error || "重扫失败", "error");
    }
  }

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
      const res = await cmd.rulePack.save(parsed);
      if (!res.ok) {
        setEditorText(JSON.stringify(parsed, null, 2));
        setEditorError(res.error || "校验未通过");
        return;
      }
      await refreshList();
      onChanged?.();
      pushToast(`已导入规则包「${res.data?.name || file.name}」并即时生效`, "success");
    } catch (err: any) {
      pushToast(`JSON 解析失败：${err?.message || "文件格式无效"}`, "error");
    }
  }

  async function handleEdit(packId: string) {
    const r = await cmd.rulePack.get(packId);
    if (!r.ok || !r.data) {
      pushToast(r.error || "读取规则包失败", "error");
      return;
    }
    setEditorError(null);
    setEditorText(JSON.stringify(r.data, null, 2));
  }

  async function handleExport(packId: string) {
    const r = await cmd.rulePack.get(packId);
    if (!r.ok || !r.data) {
      pushToast(r.error || "导出失败", "error");
      return;
    }
    const blob = new Blob([JSON.stringify(r.data, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${packId}.rulepack.json`;
    a.click();
    URL.revokeObjectURL(url);
    pushToast(`已导出 ${packId}.rulepack.json`, "success");
  }

  async function handleDelete(packId: string) {
    const r = await cmd.rulePack.del(packId);
    if (!r.ok) {
      pushToast(r.error || "删除失败", "error");
      return;
    }
    await refreshList();
    onChanged?.();
    pushToast("规则包已删除", "info");
  }

  async function handleBind(packId: string, mode: "enable" | "disable" | "auto") {
    const r = await cmd.rulePack.bind(botId, packId, mode);
    if (!r.ok || !r.data) {
      pushToast(r.error || "设置失败", "error");
      return;
    }
    setActiveIds(r.data.activeIds);
    onChanged?.();
    pushToast(mode === "enable" ? "已在本机器人启用" : mode === "disable" ? "已在本机器人禁用" : "已恢复按服务器自动匹配", "info");
  }

  async function handleCopyScripts(packId: string) {
    const r = await cmd.rulePack.copyScripts(packId, false);
    if (!r.ok || !r.data) {
      pushToast(r.error || "复制失败", "error");
      return;
    }
    pushToast(`已将 ${r.data.copied}/${r.data.total} 个配套脚本导入全局脚本库`, "success");
  }

  async function handleSaveEditor() {
    if (editorText === null) return;
    setEditorError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(editorText.replace(/^\uFEFF/, ""));
    } catch (e: any) {
      setEditorError(`JSON 语法错误：${e?.message || "无效格式"}`);
      return;
    }
    setSaving(true);
    const r = await cmd.rulePack.save(parsed);
    setSaving(false);
    if (!r.ok) {
      setEditorError(r.error || "校验未通过");
      return;
    }
    setEditorText(null);
    await refreshList();
    onChanged?.();
    pushToast(`已保存并热生效「${r.data?.name || ""}」`, "success");
  }

  const editing = editorText !== null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? "导入 / 编辑 JSON 规则包" : "服务器规则包（免构建热加载）"}
      size="xl"
      footer={
        editing ? (
          <>
            <Button type="button" variant="ghost" onClick={() => setEditorText(null)}>
              返回列表
            </Button>
            <Button type="button" variant="secondary" onClick={() => setEditorText(JSON.stringify(EXAMPLE_PACK, null, 2))}>
              <Sparkles className="h-3.5 w-3.5" /> 填入示例模板
            </Button>
            <Button type="button" variant="primary" disabled={saving} onClick={handleSaveEditor}>
              {saving ? "保存中…" : "保存并热生效"}
            </Button>
          </>
        ) : (
          <>
            <input ref={fileRef} type="file" accept=".json,application/json" onChange={handleFileSelect} className="hidden" />
            <Button type="button" variant="ghost" onClick={handleReloadDir}>
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} /> 扫描目录
            </Button>
            <Button type="button" variant="secondary" onClick={() => fileRef.current?.click()}>
              <Upload className="h-3.5 w-3.5" /> 导入 JSON 文件
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                setEditorError(null);
                setEditorText(JSON.stringify(EXAMPLE_PACK, null, 2));
              }}
            >
              <Plus className="h-3.5 w-3.5" /> 新建 / 粘贴 JSON
            </Button>
          </>
        )
      }
    >
      {editing ? (
        <div className="space-y-2.5">
          <p className="text-xs text-muted">
            一份 JSON 规则包即可为特定服务器提供正则监听、分桶估值、精简日志、联动动作（指令/脚本/模块/推送）、快捷按键及龙核心/VexView 配置，无需重新编译引擎或前端。
          </p>
          <textarea
            value={editorText}
            onChange={(e) => setEditorText(e.target.value)}
            rows={18}
            spellCheck={false}
            className="w-full rounded-lg border border-border bg-surface-2/60 p-3 font-mono text-xs leading-relaxed text-fg outline-none focus:ring-2 focus:ring-accent/50"
          />
          {editorError && (
            <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
              {editorError}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-2.5">
          <p className="text-xs text-muted">
            可在此直接导入 `.json` 规则包，或将文件放入引擎数据目录 `rule-packs/*.json` 后点「扫描目录」。按服务器地址自动匹配，也可对当前机器人单独启用/禁用。
          </p>
          {packs.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border py-10 text-center text-muted">
              <Package className="h-7 w-7 opacity-50" />
              <p className="text-sm">还没有已加载的规则包</p>
              <p className="text-xs">点击下方「导入 JSON 文件」或「新建 / 粘贴 JSON」填入示例体验</p>
            </div>
          ) : (
            <div className="space-y-2">
              {packs.map((p) => {
                const isActive = activeIds.includes(p.id);
                const counts = countBadges(p);
                return (
                  <div
                    key={p.id}
                    className={cn(
                      "rounded-xl border p-3 transition-colors",
                      isActive ? "border-accent/50 bg-accent/5" : "border-border bg-surface-2/40",
                    )}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-semibold">{p.name}</span>
                          <Badge tone={isActive ? "accent" : "neutral"}>{isActive ? "已生效" : "未生效"}</Badge>
                          <Badge tone="neutral">{p.source === "file" ? "目录文件" : "网页导入"}</Badge>
                          <span className="font-mono text-[10px] text-muted">{p.id}</span>
                        </div>
                        {p.description && <p className="mt-1 text-xs text-muted">{p.description}</p>}
                        <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px] text-muted">
                          {p.matchHost.length > 0 && (
                            <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10px]">
                              服：{p.matchHost.join(", ")}
                            </span>
                          )}
                          {counts.map((c) => (
                            <span key={c} className="rounded bg-surface px-1.5 py-0.5 text-[10px]">
                              {c}
                            </span>
                          ))}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1">
                        {isActive ? (
                          <Button type="button" size="sm" variant="secondary" onClick={() => handleBind(p.id, "disable")}>
                            在本号禁用
                          </Button>
                        ) : (
                          <Button type="button" size="sm" variant="primary" onClick={() => handleBind(p.id, "enable")}>
                            为本号启用
                          </Button>
                        )}
                        {p.counts.scripts > 0 && (
                          <button
                            type="button"
                            onClick={() => handleCopyScripts(p.id)}
                            title="将附带脚本复制到全局脚本库"
                            className="rounded p-1.5 text-muted hover:bg-surface hover:text-fg"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleExport(p.id)}
                          title="导出 JSON"
                          className="rounded p-1.5 text-muted hover:bg-surface hover:text-fg"
                        >
                          <Download className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleEdit(p.id)}
                          title="编辑 JSON"
                          className="rounded p-1.5 text-muted hover:bg-surface hover:text-fg"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(p.id)}
                          title="删除"
                          className="rounded p-1.5 text-muted hover:bg-surface hover:text-danger"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
