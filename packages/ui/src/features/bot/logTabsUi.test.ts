import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import Console from "./Console";
import LogTabsSettings from "./LogTabsSettings";
import { availableLogTabs, DEFAULT_LOG_TABS, loadLogTabs, saveLogTabs } from "./logTabs";

const pack = { id: "pack:demo:score", label: "积分" };
const config = { tabs: [pack, ...DEFAULT_LOG_TABS.tabs], defaultId: pack.id };
const server = "mc.example.com:25566";
const other = "other.example.com:25566";
const renamed = { id: "all", label: "新服全部" };

const bot = { id: "alpha", host: "mc.example.com", activeRulePacks: [{ id: "demo" }] };
const state = { bots: [bot], conn: { status: "online" }, logs: { alpha: [{ time: "", level: "chat", text: "新服消息" }] } };
const { getBotConfig, active } = vi.hoisted(() => ({ getBotConfig: vi.fn(), active: vi.fn() }));
vi.mock("@/store/useStore", () => ({ useStore: (select: (store: typeof state) => unknown) => select(state) }));
vi.mock("@/lib/engine", () => ({ cmd: { getBotConfig, rulePack: { active } } }));
vi.mock("@/adapters", () => ({ serverFishingLogs: vi.fn() }));
vi.mock("./MonitorPanel", () => ({ default: () => null }));
vi.mock("./SessionLogPanel", () => ({ default: () => null }));

let cursor = 0;
type Hook = { current: unknown; deps?: unknown[] };
const hooks: Hook[] = [];
function slot(initial?: unknown): Hook {
  return hooks[cursor++] ??= { current: initial };
}
function memoize(create: () => unknown, deps: unknown[]) {
  const hook = slot();
  if (!hook.deps || deps.some((value, index) => value !== hook.deps?.[index])) {
    hook.deps = deps;
    hook.current = create();
  }
  return hook.current;
}
vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  memo: (component: unknown) => component,
  useState: (initial: unknown) => {
    const hook = slot(initial);
    return [hook.current, (value: unknown) => { hook.current = value; }];
  },
  useRef: slot,
  useMemo: memoize,
  useEffect: memoize,
}));

afterEach(() => {
  hooks.length = cursor = 0;
  bot.host = "mc.example.com";
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function elements(node: ReactNode): ReactElement[] {
  return Children.toArray(node).flatMap(child => isValidElement<{ children?: ReactNode }>(child)
    ? [child, ...elements(child.props.children)] : []);
}

function settings(onSave = vi.fn()) {
  cursor = 0;
  return LogTabsSettings({ server, config, packs: [], onClose: vi.fn(), onSave });
}

it("同服账号未启用默认规则包时，设置仍标明原默认项，可以改回自动", () => {
  const select = () => elements(settings().props.children).find(item => item.type === "select")!;
  expect(renderToStaticMarkup(select())).toMatch(/<option [^>]*selected=""[^>]*>积分（规则包未加载）<\/option>/);
  select().props.onChange({ target: { value: "" } });
  expect(select().props.value).toBe("");
});

it("同服账号未启用规则包时改名，原账号的规则包位置不变", () => {
  const onSave = vi.fn();
  const name = elements(settings().props.children).find(item => item.props.value === "全部")!;
  name.props.onChange({ target: { value: "所有记录" } });
  elements(settings(onSave).props.footer).find(item => item.props.children === "保存")!.props.onClick();
  const shared = availableLogTabs(onSave.mock.calls[0][0], [pack]);
  expect(shared.slice(0, 2)).toEqual([pack, { id: "all", label: "所有记录" }]);
});

function consoleElements() {
  cursor = 0;
  return elements(Console({ botId: bot.id }));
}

async function openConsole() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  getBotConfig.mockImplementation(async () => ({ ok: true, data: { host: bot.host, port: 25566 } }));
  const view = { id: "score", label: pack.label, include: ["旧服"] };
  active.mockResolvedValue({ ok: true, data: { packs: [{ id: "demo", logViews: [view] }] } });
  saveLogTabs(server, "chat");
  consoleElements();
  await vi.waitFor(() => expect(consoleElements().some(item => item.props.title === pack.label)).toBe(true));
}

it("切服后新规则包返回前不使用旧规则过滤新服消息", async () => {
  await openConsole();
  bot.host = "other.example.com";
  saveLogTabs(other, { tabs: [pack, renamed], defaultId: pack.id });
  let finish!: () => void;
  active.mockReturnValue(new Promise(resolve => {
    finish = () => resolve({ ok: true, data: { packs: [{ id: "demo", logViews: [{ id: "score", label: pack.label }] }] } });
  }));
  consoleElements();
  await vi.waitFor(() => expect(consoleElements().some(item => item.props.title === renamed.label)).toBe(true));
  const rows = consoleElements();
  expect(rows.some(item => item.props.line?.text === "新服消息")).toBe(true);
  expect(rows.some(item => item.props.title === pack.label)).toBe(false);
  finish();
  await vi.waitFor(() => expect(consoleElements().find(item => item.props["aria-pressed"])?.props.title).toBe(pack.label));
});

it("端口确认前选中后来被隐藏的操作栏，不覆盖新服记住的消息栏", async () => {
  await openConsole();
  bot.host = "other.example.com";
  saveLogTabs(other, { tabs: [renamed, { id: "op", label: "操作", hidden: true }], defaultId: "" });
  saveLogTabs(other, "chat");
  consoleElements().find(item => item.props.title === "操作")!.props.onClick();
  await vi.waitFor(() => expect(consoleElements().some(item => item.props.title === renamed.label)).toBe(true));
  expect(loadLogTabs(other, "beta").lastId).toBe("chat");
  expect(consoleElements().find(item => item.props["aria-pressed"])?.props.title).toBe("消息");
});

it.each([
  { edit: "改名", reset: false, defaultId: "", hidden: false, lastId: "chat", title: "聊天" },
  { edit: "隐藏消息", reset: false, defaultId: "", hidden: true, lastId: "", title: "全部" },
  { edit: "指定默认项", reset: false, defaultId: "op", hidden: false, lastId: "", title: "操作" },
  { edit: "恢复默认", reset: true, defaultId: "", hidden: false, lastId: "", title: "全部" },
])("保存设置后，当前显示和同服另一账号读回的选择一致（$edit）", async ({ reset, defaultId, hidden, lastId, title }) => {
  await openConsole();
  const dialog = () => consoleElements().find(item => item.type === LogTabsSettings);
  consoleElements().find(item => item.props.title === "日志分栏设置")!.props.onClick();
  await vi.waitFor(() => expect(dialog()).toBeDefined());
  const tabs = DEFAULT_LOG_TABS.tabs.map(tab => tab.id === "chat" ? { ...tab, label: "聊天", hidden } : tab);
  dialog()!.props.onSave(reset ? DEFAULT_LOG_TABS : { tabs, defaultId }, reset);
  const saved = loadLogTabs(server, "beta");
  expect(saved.lastId).toBe(lastId);
  expect(saved.config.defaultId).toBe(defaultId);
  expect(consoleElements().find(item => item.props["aria-pressed"])?.props.title).toBe(title);
});
