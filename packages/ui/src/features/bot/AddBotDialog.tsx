import { useState, useEffect, useMemo, type FormEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Button, Input, Switch } from "@/components/ui/primitives";
import { cmd } from "@/lib/engine";
import { useStore } from "@/store/useStore";
import { cn } from "@/lib/cn";
import type { BotSettings, BotSummary, McAuth } from "@mcbot/protocol";

// 关闭态用的稳定空数组：弹窗常驻挂载，直接订阅 s.bots 会让每次状态推送都白渲染一轮
const EMPTY_BOTS: BotSummary[] = [];

const EMPTY = {
  username: "",
  host: "",
  port: "25565",
  version: "",
  loginPassword: "",
  loginCommand: "",
  note: "",
  maxReconnectAttempts: "0", // 0 = 无限
  reconnectDelay: "5",
};

export interface EditInitial {
  username: string;
  host: string;
  port?: number;
  version?: string;
  auth?: McAuth;
  loginCommand?: string;
  /** API-10：后端不再回传明文密码，仅回布尔「是否已设密码」，用于占位提示与「留空＝不改」逻辑 */
  hasLoginPassword?: boolean;
  note?: string;
  settings?: BotSettings;
}

export default function AddBotDialog({
  open,
  onClose,
  editId,
  initial,
}: {
  open: boolean;
  onClose: () => void;
  editId?: string;
  initial?: EditInitial;
}) {
  const pushToast = useStore((s) => s.pushToast);
  const [form, setForm] = useState({ ...EMPTY });
  const [auth, setAuth] = useState<McAuth>("offline");
  const [autoReconnect, setAutoReconnect] = useState(true);
  const [rawMove, setRawMove] = useState(false);
  // 编辑态：后端只告诉我们「是否已设密码」（不回明文）。据此给密码框占位提示并实现「留空＝不改」。
  const [hasSavedPassword, setHasSavedPassword] = useState(false);
  const [clearPassword, setClearPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const isEdit = !!editId;
  const identityChangedWhileEditing =
    isEdit &&
    !!initial &&
    (form.username.trim() !== (initial.username || "") ||
      form.host.trim() !== (initial.host || "") ||
      (Number(form.port) || 25565) !== (initial.port ?? 25565) ||
      auth !== (initial.auth === "microsoft" ? "microsoft" : "offline"));
  const bots = useStore((s) => (open ? s.bots : EMPTY_BOTS));
  // 已有服务器去重（按 host）：加多个号时一键复用服务器信息，省得反复输地址/端口/版本等
  const servers = useMemo(() => {
    const seen = new Map<string, { id: string; label: string }>();
    for (const b of bots) {
      if (!b.host || seen.has(b.host)) continue;
      seen.set(b.host, { id: b.id, label: b.note || b.host });
    }
    return [...seen.values()];
  }, [bots]);
  async function fillFromServer(botId: string) {
    const r = await cmd.getBotConfig(botId);
    if (!r.ok || !r.data) return;
    const c = r.data as EditInitial;
    setForm((f) => ({
      ...f,
      host: c.host || "",
      port: String(c.port ?? 25565),
      version: c.version === "auto" ? "" : c.version || f.version,
      loginCommand: c.loginCommand || "",
      note: c.note || "",
    }));
    setAuth(c.auth === "microsoft" ? "microsoft" : "offline");
    setRawMove(!!c.settings?.rawMove);
    setAutoReconnect(c.settings?.autoReconnect !== false);
  }

  useEffect(() => {
    if (!open) return;
    if (initial) {
      const s = initial.settings || {};
      setForm({
        username: initial.username || "",
        host: initial.host || "",
        port: String(initial.port ?? 25565),
        // "auto" 是引擎内部值（自动识别），编辑框里显示为空更直观
        version: initial.version === "auto" ? "" : initial.version || "",
        loginPassword: "", // 编辑态密码框始终留空：后端不回明文，留空＝不修改
        loginCommand: initial.loginCommand || "",
        note: initial.note || "",
        maxReconnectAttempts: String(s.maxReconnectAttempts ?? 0),
        reconnectDelay: String(s.reconnectDelay ?? 5),
      });
      setAuth(initial.auth === "microsoft" ? "microsoft" : "offline");
      setHasSavedPassword(!!initial.hasLoginPassword);
      setClearPassword(false);
      setAutoReconnect(s.autoReconnect !== false); // 未设/true → 开
      setRawMove(!!s.rawMove);
    } else {
      setForm({ ...EMPTY });
      setAuth("offline");
      setHasSavedPassword(false);
      setClearPassword(false);
      setAutoReconnect(true);
      setRawMove(false);
    }
    setErr(null);
  }, [open, initial]);

  function set<K extends keyof typeof form>(k: K, v: string) {
    setForm((f) => ({ ...f, [k]: v }));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!form.username.trim() || !form.host.trim()) {
      setErr("用户名和服务器地址必填");
      return;
    }
    const trimmedLoginCmd = form.loginCommand.trim();
    if (auth === "offline" && trimmedLoginCmd && !trimmedLoginCmd.startsWith("/")) {
      setErr("登录指令模板必须以 / 开头（防止把密码发送到公共聊天）");
      return;
    }
    setBusy(true);
    setErr(null);
    const payload = {
      username: form.username.trim(),
      host: form.host.trim(),
      port: Number(form.port) || 25565,
      version: form.version.trim() || undefined,
      auth,
      // 仅当用户输入了新密码才提交；留空＝不带该字段（配合引擎「空＝保留旧密码」契约，编辑态不会误清密码）
      loginPassword: auth === "offline" && form.loginPassword && !clearPassword ? form.loginPassword : undefined,
      clearLoginPassword: isEdit && clearPassword ? true : undefined,
      // 指令模板非敏感：编辑态空串=清掉回默认 /login（引擎契约），所以始终带上
      loginCommand: auth === "offline" ? trimmedLoginCmd : "",
      note: form.note.trim() || undefined,
      // 只传连接相关键；引擎侧 merge，不会覆盖模块配置/定时等其它设置
      // Forge/FML 服务器由引擎自动识别，不再手传 forge 开关
      settings: {
        autoReconnect,
        maxReconnectAttempts: Math.max(0, Number(form.maxReconnectAttempts) || 0),
        reconnectDelay: Math.max(1, Number(form.reconnectDelay) || 5),
        rawMove,
      } as BotSettings,
    };
    const res = isEdit ? await cmd.updateBot(editId!, payload) : await cmd.addBot(payload);
    setBusy(false);
    if (res.ok) {
      if (!isEdit) {
        setForm({ ...EMPTY });
        setAuth("offline");
        setAutoReconnect(true);
        setRawMove(false);
      }
      onClose();
      pushToast(isEdit ? "已保存，正在重连…" : "机器人已添加，正在连接…", "success");
    } else {
      setErr(res.error || (isEdit ? "保存失败" : "添加失败"));
    }
  }

  return (
    <Modal open={open} onClose={onClose} title={isEdit ? "编辑机器人" : "添加机器人"} size="2xl">
      <form onSubmit={submit} className="space-y-4">
        {!isEdit && servers.length > 0 && (
          <div className="rounded-lg border border-border/60 bg-surface-2/30 p-2.5">
            <div className="mb-1.5 text-[11px] font-medium text-muted">复用已有服务器（点一下自动填好地址/版本等，只需再填账号）</div>
            <div className="flex flex-wrap gap-1.5">
              {servers.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => fillFromServer(s.id)}
                  className="rounded-md border border-border bg-surface px-2 py-1 text-[11px] transition-colors hover:border-accent hover:bg-accent/10"
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* ① 账号与服务器 */}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="用户名（MC 登录名）">
            <Input value={form.username} onChange={(e) => set("username", e.target.value)} placeholder="例如 MyBot" autoFocus />
          </Field>
          <Field label="服务器备注（便于记忆，界面优先显示）">
            <Input value={form.note} onChange={(e) => set("note", e.target.value)} placeholder="例如 花果山 RPG" />
          </Field>
          <div className="grid grid-cols-[1fr_88px] gap-3">
            <Field label="服务器地址">
              <Input value={form.host} onChange={(e) => set("host", e.target.value)} placeholder="mc.example.com" />
            </Field>
            <Field label="端口">
              <Input value={form.port} onChange={(e) => set("port", e.target.value)} placeholder="25565" inputMode="numeric" />
            </Field>
          </div>
          <Field label="游戏版本（留空自动识别）">
            <Input
              value={form.version}
              onChange={(e) => set("version", e.target.value)}
              placeholder="自动识别（或点选/手填如 1.20.1）"
              list="stevedeck-mc-versions"
            />
            <datalist id="stevedeck-mc-versions">
              <option value="1.21.11" />
              <option value="1.21.8" />
              <option value="1.21.4" />
              <option value="1.21.1" />
              <option value="1.20.6" />
              <option value="1.20.4" />
              <option value="1.20.1" />
              <option value="1.19.4" />
              <option value="1.19.2" />
              <option value="1.18.2" />
              <option value="1.17.1" />
              <option value="1.16.5" />
              <option value="1.12.2" />
              <option value="1.8.8" />
            </datalist>
          </Field>
        </div>

        {/* ② 登录方式：离线（可配登录指令）/ 微软正版 */}
        <div className="rounded-lg border border-border/60 p-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium">登录方式</div>
              <p className="text-[11px] text-muted">离线服选「离线」，正版验证服务器选「微软正版」</p>
            </div>
            <div className="flex shrink-0 overflow-hidden rounded-lg border border-border text-xs">
              {([
                ["offline", "离线"],
                ["microsoft", "微软正版"],
              ] as const).map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setAuth(v)}
                  className={cn(
                    "px-3 py-1.5 transition-colors",
                    auth === v ? "bg-accent/15 text-accent" : "text-muted hover:text-fg",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {auth === "offline" ? (
            <div className="mt-2.5 grid gap-3 border-t border-border/40 pt-2.5 sm:grid-cols-2">
              <Field label="登录密码（服务器要 /login 才填）">
                <div className="space-y-1.5">
                  <Input
                    type="password"
                    disabled={clearPassword}
                    value={form.loginPassword}
                    onChange={(e) => {
                      setClearPassword(false);
                      set("loginPassword", e.target.value);
                    }}
                    placeholder={
                      clearPassword
                        ? "将在保存时清除已存密码"
                        : isEdit && hasSavedPassword
                          ? "已保存，留空＝不修改"
                          : "没有就留空"
                    }
                  />
                  {isEdit && hasSavedPassword && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <button
                        type="button"
                        onClick={() => {
                          setClearPassword((v) => !v);
                          set("loginPassword", "");
                        }}
                        className={cn(
                          "rounded px-1.5 py-0.5 transition-colors",
                          clearPassword
                            ? "bg-danger/15 text-danger"
                            : "bg-surface-2 text-muted hover:text-fg",
                        )}
                      >
                        {clearPassword ? "已标记清除密码（点此撤销）" : "清除已存密码"}
                      </button>
                      {identityChangedWhileEditing && !clearPassword && !form.loginPassword && (
                        <span className="text-amber-500">服务器/账号已变更，未填新密码将自动清除旧密码</span>
                      )}
                    </div>
                  )}
                </div>
              </Field>
              <Field label="登录指令模板（留空＝/login {password}）">
                <Input
                  value={form.loginCommand}
                  onChange={(e) => set("loginCommand", e.target.value)}
                  placeholder="例如 /l {password} 或 /login {password} {password}"
                />
              </Field>
              <p className="text-[11px] leading-relaxed text-muted sm:col-span-2">
                进服 2 秒后自动发送；{"{password}"}/{"{username}"} 会被替换，模板没写时密码自动加在末尾。
              </p>
            </div>
          ) : (
            <p className="mt-2.5 border-t border-border/40 pt-2.5 text-[11px] leading-relaxed text-muted">
              用户名填<b>微软账号邮箱</b>。首次连接按日志里的网址 + 验证码完成验证，之后引擎会记住，无需再验。
            </p>
          )}
        </div>

        {/* ③ 连接 / 重连 + 移动兼容：宽弹窗下并排，窄屏自动落单列 */}
        <div className="grid gap-3 sm:grid-cols-2 sm:items-start">
        <div className="rounded-lg border border-border/60 p-3">
          <div className="flex items-center justify-between">
            <div className="min-w-0">
              <div className="text-sm font-medium">自动重连</div>
              <p className="text-[11px] leading-relaxed text-muted">掉线自动重连；被 ban/白名单等不可恢复断开仍会停。</p>
            </div>
            <Switch checked={autoReconnect} onChange={setAutoReconnect} />
          </div>
          {autoReconnect && (
            <div className="mt-2.5 grid grid-cols-2 gap-3 border-t border-border/40 pt-2.5">
              <Field label="最大重试次数（0 = 无限）">
                <Input
                  value={form.maxReconnectAttempts}
                  onChange={(e) => set("maxReconnectAttempts", e.target.value)}
                  placeholder="0"
                  inputMode="numeric"
                />
              </Field>
              <Field label="重试间隔（秒，会指数退避）">
                <Input
                  value={form.reconnectDelay}
                  onChange={(e) => set("reconnectDelay", e.target.value)}
                  placeholder="5"
                  inputMode="numeric"
                />
              </Field>
            </div>
          )}
        </div>

        {/* 模组服兼容：Forge 自动识别，直接移动按需开启 */}
        <div className="rounded-lg border border-border/60 p-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium">直接移动（走不动时开）</div>
              <p className="text-[11px] leading-relaxed text-muted">
                模组服 bot 走不了路时开启，改发坐标包移动；普通服不用开。
              </p>
            </div>
            <Switch checked={rawMove} onChange={setRawMove} />
          </div>
          <p className="mt-2.5 border-t border-border/40 pt-2.5 text-[11px] leading-relaxed text-muted">
            Forge/FML 模组服会在连接时自动识别并适配握手，无需手动开关。
          </p>
        </div>
        </div>

        {err && <div className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{err}</div>}

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {isEdit ? "保存修改" : "添加并连接"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: children 即控件，包裹式关联在运行时成立（点标题可聚焦控件）
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-muted">{label}</span>
      {children}
    </label>
  );
}
