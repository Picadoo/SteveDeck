import { useState } from "react";
import { ArrowDown, ArrowUp, Eye, EyeOff, Plus, Trash2 } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Button, IconButton, Input } from "@/components/ui/primitives";
import { availableLogTabs, DEFAULT_LOG_TABS, keywordTerms, type LogTab, type LogTabsConfig } from "./logTabs";

export default function LogTabsSettings({
  server, config, packs, onClose, onSave,
}: {
  server: string;
  config: LogTabsConfig;
  packs: LogTab[];
  onClose: () => void;
  onSave: (config: LogTabsConfig, reset: boolean) => void;
}) {
  const [draft, setDraft] = useState(config);
  const [reset, setReset] = useState(false);
  const tabs = availableLogTabs(draft, packs);
  const ordered = draft.tabs.concat(tabs.filter((tab) => !draft.tabs.includes(tab)));
  const visible = tabs.filter((tab) => !tab.hidden);
  const missingDefault = draft.defaultId.startsWith("pack:") && !visible.some((tab) => tab.id === draft.defaultId);
  const error = !visible.some((tab) => !tab.id.startsWith("pack:"))
    ? "请至少显示一个内置或自定义分栏"
    : tabs.some((tab) => !tab.label.trim() || (tab.keywords !== undefined && !keywordTerms(tab.keywords).length))
      ? "请填写分栏名称和关键字"
      : "";

  function update(next: LogTab[]) {
    const cleared = tabs.some((tab) => tab.id === draft.defaultId) && !next.some((tab) => tab.id === draft.defaultId && !tab.hidden);
    setDraft({ tabs: next, defaultId: cleared ? "" : draft.defaultId });
  }

  function move(index: number, target: number) {
    const next = ordered.slice();
    const from = ordered.indexOf(tabs[index]);
    const to = ordered.indexOf(tabs[target]);
    [next[from], next[to]] = [next[to], next[from]];
    update(next);
  }

  function save() {
    const trimmed = draft.tabs.map((tab) => ({
      ...tab, label: tab.label.trim(), ...(tab.keywords !== undefined && { keywords: tab.keywords.trim() }),
    }));
    onSave({ ...draft, tabs: trimmed }, reset);
  }

  return (
    <Modal
      open
      title="日志分栏设置"
      size="lg"
      onClose={onClose}
      footer={
        <div className="w-full">
          {error && <p role="alert" className="mb-2 text-xs text-danger">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" className="mr-auto" onClick={() => { setDraft(DEFAULT_LOG_TABS); setReset(true); }}>恢复默认</Button>
            <Button size="sm" onClick={onClose}>取消</Button>
            <Button size="sm" variant="primary" disabled={!!error} onClick={save}>保存</Button>
          </div>
        </div>
      }
    >
      <div className="space-y-3 text-xs">
        <p className="break-all text-muted">{server} · 仅保存在本机，同服机器人共享</p>
        <label className="flex items-center gap-2">
          <span className="shrink-0">默认分栏</span>
          <select
            className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-surface px-2 text-fg"
            value={draft.defaultId}
            onChange={(event) => setDraft({ ...draft, defaultId: event.target.value })}
          >
            <option value="">自动（记住上次，首次跟随适配）</option>
            {missingDefault && (
              <option value={draft.defaultId} disabled>
                {draft.tabs.find((tab) => tab.id === draft.defaultId)?.label ?? draft.defaultId}（规则包未加载）
              </option>
            )}
            {visible.map((tab) => <option key={tab.id} value={tab.id}>{tab.label}</option>)}
          </select>
        </label>
        <p className="leading-relaxed text-muted">关键字用空格或逗号分隔，命中任一词即可。用 -词 排除，不区分大小写。隐藏或删除分栏不会清空日志。</p>
        {tabs.map((tab, index) => {
          const custom = tab.keywords !== undefined;
          const original = DEFAULT_LOG_TABS.tabs.find((item) => item.id === tab.id) ?? packs.find((pack) => pack.id === tab.id);
          const change = (patch: Partial<LogTab>) => update(ordered.map((item) => item === tab ? { ...item, ...patch } : item));
          const toggle = `${tab.hidden ? "显示" : "隐藏"}${tab.label}`;
          return (
            <div key={tab.id} className="space-y-1.5 rounded-lg border border-border p-2">
              <div className="flex items-center gap-1">
                <span className="min-w-0 flex-1 truncate text-muted">
                  {custom ? "自定义" : `${tab.id.startsWith("pack:") ? "规则包" : "内置"} · ${original?.label}`}
                  {tab.hidden && " · 已隐藏"}
                </span>
                <IconButton title={toggle} aria-label={toggle} onClick={() => change({ hidden: !tab.hidden })}>
                  {tab.hidden ? <EyeOff size={16} /> : <Eye size={16} />}
                </IconButton>
                <IconButton title="上移" aria-label={`上移${tab.label}`} disabled={!index} className="disabled:opacity-30" onClick={() => move(index, index - 1)}>
                  <ArrowUp size={16} />
                </IconButton>
                <IconButton title="下移" aria-label={`下移${tab.label}`} disabled={index === tabs.length - 1} className="disabled:opacity-30" onClick={() => move(index, index + 1)}>
                  <ArrowDown size={16} />
                </IconButton>
                {custom && (
                  <IconButton title="删除" aria-label={`删除${tab.label}`} className="hover:text-danger" onClick={() => update(ordered.filter((item) => item !== tab))}>
                    <Trash2 size={16} />
                  </IconButton>
                )}
              </div>
              <Input aria-label={`分栏 ${index + 1} 名称`} placeholder="分栏名称" maxLength={24} value={tab.label} onChange={(event) => change({ label: event.target.value })} />
              {custom && (
                <Input aria-label={`${tab.label}关键字`} placeholder="关键字，如 掉落,奖励 -经验" maxLength={256} value={tab.keywords} onChange={(event) => change({ keywords: event.target.value })} />
              )}
            </div>
          );
        })}
        <Button className="w-full" onClick={() => update([...ordered, { id: `custom:${Date.now()}`, label: "", keywords: "" }])}>
          <Plus size={16} />添加关键字分栏
        </Button>
      </div>
    </Modal>
  );
}
