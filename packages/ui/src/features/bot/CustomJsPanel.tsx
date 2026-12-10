import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Play, Square, Save, Trash2, FileCode2, AlertTriangle, Pin } from "lucide-react";
import { Button, Input } from "@/components/ui/primitives";
import { cmd } from "@/lib/engine";
import { useStore } from "@/store/useStore";
import { cn } from "@/lib/cn";
import type { BotSummary } from "@mcbot/protocol";

const SAMPLE = `// 可用：api, bot, log, sleep, chat, Vec3, require
// 示例：报告状态 → 回城 → 绕个圈
log("坐标 " + JSON.stringify(api.pos()));
chat("/spawn");
await sleep(2000);
for (let i = 0; i < 4 && !api.stopped; i++) {
  const p = api.pos();
  await api.goto(p.x + 5, p.y, p.z, 1);
  log("到达拐角 " + (i + 1));
}
log("完成");`;

const JS_SNIPPETS: { key: string; label: string; code: string }[] = [
  { key: "basic", label: "基础：坐标移动与状态", code: SAMPLE },
  {
    key: "chat-watch",
    label: "监听：聊天关键词自动回复",
    code: `// 经 api.on 注册的事件会在脚本停止时自动解绑回收
api.on("messagestr", (msg) => {
  if (api.stopped) return;
  if (msg.includes("在吗")) {
    log("收到询问：" + msg);
    chat("我在挂机中~");
  }
});
log("已开始监听聊天，点击「停止」可退出");
while (!api.stopped) {
  await sleep(1000);
}`,
  },
  {
    key: "container",
    label: "巡检：统计背包并开箱存物",
    code: `const obs = api.observe();
log("当前背包已用槽位：" + JSON.stringify(obs?.inventorySlots));
// 填写箱子坐标后取消下方注释：
// const win = await api.openContainer(100, 64, -200);
// if (win) {
//   for (const item of bot.inventory.items()) {
//     await bot.currentWindow.deposit(item.type, item.metadata, item.count);
//   }
//   api.closeWindow();
// }`,
  },
  {
    key: "steps",
    label: "联动：复用内置积木步骤试跑",
    code: `// 把声明式积木步骤作为临时草稿运行（自动带寻路/GUI等待/安全过滤）
api.runSteps([
  { do: "equip_best_weapon" },
  { do: "chat", msg: "准备完毕，开始巡检" },
  { do: "wait", s: 2 },
], "JS联动步骤");`,
  },
];

export default function CustomJsPanel({ bot }: { bot: BotSummary }) {
  const pushToast = useStore((s) => s.pushToast);
  const [list, setList] = useState<{ name: string; pinned: boolean; updatedAt: number | null }[]>([]);
  const [name, setName] = useState("");
  const [code, setCode] = useState(SAMPLE);
  // 删除两段确认：记录「待确认删除」的脚本名，2.5s 内再点才删
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 脏判断基线：上次 load/save 时的代码
  const baseline = useRef<string | null>(SAMPLE);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const running = !!bot.modules.script && bot.modules.script.startsWith("JS:");
  const runningName = running ? bot.modules.script!.slice(3) : null;

  async function refresh(alive?: () => boolean) {
    const r = await cmd.js.list(bot.id);
    if (alive && !alive()) return;
    if (r.ok && Array.isArray(r.data)) setList(r.data);
  }
  useEffect(() => {
    let cancelled = false;
    refresh(() => !cancelled);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id]);

  const loadArm = useRef<{ name: string; at: number } | null>(null);
  async function load(n: string) {
    if (baseline.current !== null && code !== baseline.current) {
      const arm = loadArm.current;
      if (!arm || arm.name !== n || Date.now() - arm.at > 3000) {
        loadArm.current = { name: n, at: Date.now() };
        pushToast(`当前代码有未保存的修改——3 秒内再点一次「${n}」将丢弃并加载`, "info");
        return;
      }
    }
    loadArm.current = null;
    const r = await cmd.js.get(bot.id, n);
    if (r.ok && r.data) {
      setName(r.data.name);
      setCode(r.data.code);
      baseline.current = r.data.code;
    } else {
      pushToast(r.error || `加载「${n}」失败`, "error");
    }
  }

  const snippetArm = useRef<{ key: string; at: number } | null>(null);
  function pickSnippet(key: string) {
    const snip = JS_SNIPPETS.find((x) => x.key === key);
    if (!snip) return;
    if (baseline.current !== null && code !== baseline.current && code.trim() !== "") {
      const arm = snippetArm.current;
      if (!arm || arm.key !== key || Date.now() - arm.at > 3000) {
        snippetArm.current = { key, at: Date.now() };
        pushToast(`当前代码有未保存修改——3 秒内再选一次「${snip.label}」将覆盖编辑器`, "info");
        return;
      }
    }
    snippetArm.current = null;
    setCode(snip.code);
    baseline.current = snip.code;
    pushToast(`已载入模板：${snip.label}`, "success");
  }

  function handleCodeKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const ta = e.currentTarget;
    const start = ta.selectionStart ?? 0;
    const end = ta.selectionEnd ?? start;
    const next = `${code.slice(0, start)}  ${code.slice(end)}`;
    setCode(next);
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.selectionStart = start + 2;
        textareaRef.current.selectionEnd = start + 2;
      }
    });
  }

  async function save() {
    if (!name.trim()) return pushToast("请填写脚本名", "error");
    const r = await cmd.js.save(bot.id, name.trim(), code);
    if (r.ok) {
      pushToast("已保存", "success");
      baseline.current = code;
      refresh();
    } else pushToast(r.error || "保存失败", "error");
  }
  async function run() {
    const r = await cmd.js.run(bot.id, name.trim() || "临时脚本", code);
    if (!r.ok) pushToast(r.error || "运行失败", "error");
  }
  async function stop() {
    await cmd.js.stop(bot.id);
  }
  function requestDel(n: string) {
    if (confirmDel !== n) {
      setConfirmDel(n);
      if (confirmTimer.current) clearTimeout(confirmTimer.current);
      confirmTimer.current = setTimeout(() => setConfirmDel(null), 2500);
      return;
    }
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    setConfirmDel(null);
    void (async () => {
      const r = await cmd.js.del(bot.id, n);
      if (!r.ok) return pushToast(r.error || "删除失败", "error");
      pushToast(`已删除「${n}」`, "success");
      if (n === name) setName("");
      refresh();
    })();
  }
  async function togglePin(n: string, pinned: boolean) {
    const r = await cmd.js.pin(bot.id, n, pinned);
    if (r.ok) {
      refresh();
      pushToast(pinned ? "已置顶到模块页" : "已取消置顶", "success");
    } else pushToast(r.error || "操作失败", "error");
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2 rounded-lg bg-warning/10 p-2.5 text-[11px] text-warning">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>自定义 JS 在引擎主机上以完整权限执行，只运行你信任的代码。共享部署可设 ENGINE_ALLOW_JS=0 关闭。</span>
      </div>

      {list.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {list.map((s) => (
            <span
              key={s.name}
              className="group flex items-center gap-1 rounded-md border border-border bg-surface-2 px-2 py-1 text-xs"
            >
              <button type="button" onClick={() => load(s.name)} className="flex items-center gap-1 hover:text-accent">
                <FileCode2 className="h-3 w-3" /> {s.name}
              </button>
              <button
                type="button"
                onClick={() => togglePin(s.name, !s.pinned)}
                title={s.pinned ? "取消置顶" : "置顶到模块页一键开关"}
              >
                <Pin className={cn("h-3 w-3", s.pinned ? "fill-accent text-accent" : "text-muted opacity-50 hover:opacity-100")} />
              </button>
              <button
                type="button"
                onClick={() => requestDel(s.name)}
                title={confirmDel === s.name ? "再点一次确认删除" : "删除"}
              >
                {confirmDel === s.name ? (
                  <span className="text-[10px] font-medium text-danger">确认?</span>
                ) : (
                  <Trash2 className="h-3 w-3 text-danger opacity-50 hover:opacity-100" />
                )}
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="脚本名（用于保存/运行）"
          className="min-w-[160px] flex-1"
        />
        <select
          value=""
          onChange={(e) => {
            if (e.target.value) pickSnippet(e.target.value);
          }}
          className="h-9 rounded-lg border border-border bg-surface px-2 text-xs text-muted outline-none focus:ring-2 focus:ring-accent/50"
          title="插入常用代码模板"
        >
          <option value="">插入模板…</option>
          {JS_SNIPPETS.map((sn) => (
            <option key={sn.key} value={sn.key}>
              {sn.label}
            </option>
          ))}
        </select>
        <Button type="button" size="sm" variant="secondary" onClick={save}>
          <Save className="h-3.5 w-3.5" /> 保存
        </Button>
        {running ? (
          <Button type="button" size="sm" variant="secondary" onClick={stop}>
            <Square className="h-3.5 w-3.5" /> 停止
          </Button>
        ) : (
          <Button type="button" size="sm" variant="primary" disabled={!bot.online} onClick={run}>
            <Play className="h-3.5 w-3.5" /> 运行
          </Button>
        )}
      </div>

      <textarea
        ref={textareaRef}
        value={code}
        onChange={(e) => setCode(e.target.value)}
        onKeyDown={handleCodeKeyDown}
        spellCheck={false}
        className="h-72 w-full resize-y rounded-lg border border-border bg-surface-2/50 p-3 font-mono text-xs leading-relaxed outline-none focus:border-accent"
        placeholder="// JavaScript…（可 await，支持 Tab 缩进）"
      />

      {running && (
        <p className="text-[11px] text-success">
          运行中：{runningName} · 输出见「日志」/概览「最近动态」
        </p>
      )}

      <details className="rounded-lg border border-border p-3 text-xs">
        <summary className="cursor-pointer font-medium">可用 API 文档</summary>
        <div className="mt-2 grid gap-1 text-muted sm:grid-cols-2">
          <Doc k="bot" v="原始 mineflayer 实例（完整能力）" />
          <Doc k="log(...args)" v="输出到日志 / 最近动态" />
          <Doc k="chat(msg)" v="发送聊天 / 命令" />
          <Doc k="await sleep(ms)" v="等待毫秒（≤600s）" />
          <Doc k="api.stopped" v="是否被停止（循环里判断）" />
          <Doc k="api.pos()" v="当前坐标 Vec3" />
          <Doc k="api.health()" v="{ health, food }" />
          <Doc k="await api.goto(x,y,z,range?,ms?)" v="轻量 2.5D 寻路 + 超时保护" />
          <Doc k="api.stopGoto()" v="立即停止寻路" />
          <Doc k="api.runSteps(steps, label?)" v="临时试跑一段积木步骤" />
          <Doc k="api.on / once / setInterval" v="受控监听与定时器（停止自动回收）" />
          <Doc k="await api.openContainer(x,y,z)" v="打开容器，返回窗口" />
          <Doc k="await api.clickSlot(slot,btn?,mode?)" v="点击当前窗口槽位" />
          <Doc k="api.closeWindow()" v="关闭窗口" />
          <Doc k="api.observe()" v="完整感知快照" />
          <Doc k="Vec3 / require / api.mineflayer" v="可直接使用" />
        </div>
      </details>
    </div>
  );
}

function Doc({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <code className="rounded bg-surface-2 px-1 text-fg">{k}</code> — {v}
    </div>
  );
}
