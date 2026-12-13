import type { ChatSegment, CommandAck, LogLine } from "@mcbot/protocol";
import { mcPlain } from "@/lib/format";

export interface LogTab {
  id: string;
  label: string;
  hidden?: boolean;
  keywords?: string;
}

export interface LogTabsConfig {
  tabs: LogTab[];
  defaultId: string;
}

export const DEFAULT_LOG_TABS: LogTabsConfig = {
  tabs: [
    { id: "all", label: "全部" },
    { id: "chat", label: "消息" },
    { id: "op", label: "操作" },
    { id: "fishing", label: "钓鱼" },
    { id: "sessions", label: "连接" },
  ],
  defaultId: "",
};

export const EMPTY_LOG_PROFILE = { server: "", config: DEFAULT_LOG_TABS, lastId: "" };

export function logServerAddress(host: string, port: number) {
  if (typeof host !== "string") return "";
  const name = host.trim().toLowerCase().replace(/^\[(.+)\]$/, "$1");
  if (!name || !Number.isInteger(port) || port < 1 || port > 65535) return "";
  return `${name.includes(":") ? `[${name}]` : name}:${port}`;
}

export async function resolveLogProfile(
  botId: string,
  host: string,
  getConfig: (id: string) => Promise<CommandAck<{ host: string; port: number }>>,
) {
  try {
    const { ok, data } = await getConfig(botId);
    if (!ok || !data) return EMPTY_LOG_PROFILE;
    const server = logServerAddress(data.host, data.port);
    if (!server || server !== logServerAddress(host, data.port)) return EMPTY_LOG_PROFILE;
    return { server, ...loadLogTabs(server, botId) };
  } catch {
    return EMPTY_LOG_PROFILE;
  }
}

export function keywordTerms(keywords: string) {
  return keywords.toLowerCase().split(/[\s,，]+/).filter((word) => word && word !== "-");
}

export function validLogTabId(tabs: LogTab[], id: unknown) {
  if (typeof id !== "string" || !id) return "";
  const tab = tabs.find((item) => item.id === id);
  if (!tab) return id.startsWith("pack:") ? id : "";
  return tab.hidden ? "" : id;
}

function parseConfig(raw: string): LogTabsConfig {
  const data = JSON.parse(raw);
  if (!Array.isArray(data?.tabs)) return DEFAULT_LOG_TABS;
  const tabs: LogTab[] = [];
  const seen = new Set<string>();
  for (const item of data.tabs) {
    if (typeof item?.id !== "string" || seen.has(item.id)) continue;
    const builtin = DEFAULT_LOG_TABS.tabs.find((tab) => tab.id === item.id);
    const custom = item.id.startsWith("custom:");
    if (!builtin && !custom && !item.id.startsWith("pack:")) continue;
    const label = typeof item.label === "string" ? item.label.trim().slice(0, 24) : "";
    const keywords = typeof item.keywords === "string" ? item.keywords.trim().slice(0, 256) : "";
    if (!label || (custom && !keywordTerms(keywords).length)) continue;
    seen.add(item.id);
    tabs.push({ id: item.id, label, hidden: item.hidden === true, ...(custom && { keywords }) });
  }
  tabs.push(...DEFAULT_LOG_TABS.tabs.filter((tab) => !seen.has(tab.id)));
  if (!tabs.some((tab) => !tab.hidden && !tab.id.startsWith("pack:"))) {
    const index = tabs.findIndex((tab) => tab.id === "all");
    tabs[index] = { ...tabs[index], hidden: false };
  }
  return { tabs, defaultId: validLogTabId(tabs, data.defaultId) };
}

const storageKey = (server: string) => `mcbot.logTabs.v1.${server}`;

export function loadLogTabs(server: string, botId: string) {
  let config = DEFAULT_LOG_TABS;
  let lastId = "";
  if (!server) return { config, lastId };
  try {
    const raw = localStorage.getItem(storageKey(server));
    if (raw) config = parseConfig(raw);
    lastId = localStorage.getItem(`${storageKey(server)}.last`) ||
      (!raw && localStorage.getItem(`mcbot.logView.${botId}`)) || "";
  } catch {
    return { config, lastId };
  }
  return { config, lastId };
}

export function saveLogTabs(server: string, value: LogTabsConfig | string, lastId = "") {
  if (!server) return false;
  const key = storageKey(server);
  try {
    if (typeof value !== "string") localStorage.setItem(key, JSON.stringify(value));
    const selected = typeof value === "string" ? value : lastId;
    if (selected) localStorage.setItem(`${key}.last`, selected);
    else localStorage.removeItem(`${key}.last`);
    return true;
  } catch {
    return false;
  }
}

export function availableLogTabs(config: LogTabsConfig, packs: LogTab[]) {
  const active = new Set(packs.map((tab) => tab.id));
  const tabs = config.tabs.filter((tab) => !tab.id.startsWith("pack:") || active.has(tab.id));
  return tabs.concat(packs.filter((pack) => !tabs.some((tab) => tab.id === pack.id)));
}

export function activeLogTab(tabs: LogTab[], preferredId: string, fishing: boolean) {
  return tabs.find((tab) => tab.id === preferredId) ??
    (fishing ? tabs.find((tab) => tab.id === "fishing") : undefined) ??
    tabs.find((tab) => tab.id === "all") ?? tabs[0];
}

function keptSegments(segments: ChatSegment[] | undefined, keep: boolean[], plain: string) {
  if (!segments?.length) return;
  const result: ChatSegment[] = [];
  let row = 0;
  let previous = -1;
  for (const segment of segments) {
    const parts = segment.text.split(/\r?\n/);
    for (const [index, text] of parts.entries()) {
      if (index) row++;
      if (!keep[row] || !text) continue;
      if (previous >= 0 && previous !== row) result.push({ text: "\n" });
      result.push({ ...segment, text });
      previous = row;
    }
  }
  if (row + 1 === keep.length && mcPlain(result.map((part) => part.text).join("")) === plain) return result;
}

export function createLogFilter(terms: string[], mode: "record" | "keywords" = "record") {
  const include = terms.filter((word) => !word.startsWith("-"));
  const exclude = terms.filter((word) => word.startsWith("-") && word.length > 1).map((word) => word.slice(1));
  if (!include.length && !exclude.length) return (logs: LogLine[]) => logs;
  const cache = new WeakMap<LogLine, LogLine | null>();
  function matches(plain: string) {
    const text = plain.toLowerCase();
    const contains = (word: string) => text.includes(word);
    return (mode === "keywords" && include.length ? include.some(contains) : include.every(contains)) && !exclude.some(contains);
  }
  function filterLine(line: LogLine) {
    const plain = line.plain ?? mcPlain(line.text);
    if (mode === "record" || !line.text.includes("\n")) return matches(plain) ? line : null;
    const keep = plain.split(/\r?\n/).map(matches);
    if (keep.every(Boolean)) return line;
    if (!keep.some(Boolean)) return null;
    const text = line.text.split(/\r?\n/).filter((_, index) => keep[index]).join("\n");
    const filtered = mcPlain(text);
    return { ...line, text, plain: filtered, segments: keptSegments(line.segments, keep, filtered) };
  }
  return (logs: LogLine[]) => {
    const result: LogLine[] = [];
    for (const line of logs) {
      let match = cache.get(line);
      if (match === undefined) {
        match = filterLine(line);
        cache.set(line, match);
      }
      if (match) result.push(match);
    }
    return result;
  };
}
