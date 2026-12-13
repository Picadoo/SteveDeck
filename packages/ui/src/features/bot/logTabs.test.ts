import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LogLine } from "@mcbot/protocol";
import { applyRulePackLogView } from "@/lib/rulePackLogFilter";
import {
  activeLogTab, availableLogTabs, createLogFilter, DEFAULT_LOG_TABS, keywordTerms,
  loadLogTabs, logServerAddress, resolveLogProfile, saveLogTabs,
} from "./logTabs";

const loot = { id: "custom:loot", label: "收获", keywords: "奖励,掉落，LOOT -经验" };
const pack = { id: "pack:demo:score", label: "积分" };
const server = logServerAddress("MC.Example.com ", 25566);

describe("日志分栏配置", () => {
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("同服跨机器人共享名称、顺序、显隐、关键字和默认项，不同端口及地址隔离", () => {
    const config = { tabs: [loot, { id: "op", label: "动作", hidden: true }], defaultId: loot.id };
    expect(saveLogTabs(server, config)).toBe(true);
    const shared = loadLogTabs(logServerAddress("mc.example.com", 25566), "other").config;
    expect(shared.tabs.map((tab) => tab.label)).toEqual(["收获", "动作", "全部", "消息", "钓鱼", "连接"]);
    expect(shared.tabs[1].hidden).toBe(true);
    expect(shared.tabs[0].keywords).toBe(loot.keywords);
    expect(shared.defaultId).toBe(loot.id);
    expect(loadLogTabs(logServerAddress("mc.example.com", 25565), "other").config).toEqual(DEFAULT_LOG_TABS);
    expect(loadLogTabs(logServerAddress("other.example.com", 25566), "other").config).toEqual(DEFAULT_LOG_TABS);
    expect(logServerAddress("[::1]", 25565)).toBe(logServerAddress("::1", 25565));
    expect(saveLogTabs(logServerAddress("", 25565), config)).toBe(false);
    expect(logServerAddress("mc.example.com", 65536)).toBe("");
  });

  it("切换账号重新确认端口，同服复用分栏和选择，原账号换端口不会串用", async () => {
    const host = "mc.example.com";
    const getConfig = vi.fn(async (id: string) => ({ ok: true, data: { host, port: id === "beta" ? 25566 : 25565 } }));
    saveLogTabs(server, { tabs: [loot], defaultId: "" });
    saveLogTabs(server, loot.id);
    const shared = await resolveLogProfile("beta", host, getConfig);
    expect(shared.config.tabs[0].id).toBe(loot.id);
    expect(shared.lastId).toBe(loot.id);
    const changed = await resolveLogProfile("alpha", host, getConfig);
    expect(changed.config).toEqual(DEFAULT_LOG_TABS);
    expect(changed.lastId).toBe("");
    expect(getConfig.mock.calls).toEqual([["beta"], ["alpha"]]);
  });

  it("配置失败、异常、地址过期或端口无效时不读取旧服、默认端口或旧账号选择", async () => {
    const host = "mc.example.com";
    localStorage.setItem("mcbot.logView.alpha", "sessions");
    saveLogTabs(server, { tabs: [loot], defaultId: loot.id });
    saveLogTabs(logServerAddress(host, 25565), "chat");
    const read = vi.spyOn(localStorage, "getItem");
    const results = await Promise.all([
      resolveLogProfile("alpha", host, async () => ({ ok: false, data: { host, port: 25566 } })),
      resolveLogProfile("alpha", host, async () => { throw new Error("timeout"); }),
      resolveLogProfile("alpha", "changed.example.com", async () => ({ ok: true, data: { host, port: 25566 } })),
      resolveLogProfile("alpha", host, async () => ({ ok: true, data: { host, port: 0 } })),
    ]);
    for (const result of results) {
      expect(result).toEqual({ server: "", config: DEFAULT_LOG_TABS, lastId: "" });
      expect(saveLogTabs(result.server, "op")).toBe(false);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("未配置时保留旧选择，自动模式记住同服选择，恢复默认清除选择并跟随适配", () => {
    localStorage.setItem("mcbot.logView.alpha", "sessions");
    expect(loadLogTabs(server, "alpha").lastId).toBe("sessions");
    saveLogTabs(server, "chat");
    expect(loadLogTabs(server, "beta").lastId).toBe("chat");
    saveLogTabs(server, DEFAULT_LOG_TABS);
    const { config, lastId } = loadLogTabs(server, "alpha");
    expect(config.tabs.map((tab) => tab.label)).toEqual(["全部", "消息", "操作", "钓鱼", "连接"]);
    expect(lastId).toBe("");
    expect(activeLogTab(config.tabs, lastId, true).id).toBe("fishing");
    expect(activeLogTab(config.tabs, lastId, false).id).toBe("all");
  });

  it("默认规则包未加载时回退，激活后恢复，隐藏和删除的分栏不再选中", () => {
    saveLogTabs(server, { tabs: [pack, loot], defaultId: pack.id });
    const { config } = loadLogTabs(server, "alpha");
    expect(activeLogTab(availableLogTabs(config, []), config.defaultId, true).id).toBe("fishing");
    const active = availableLogTabs(config, [pack]);
    expect(active.filter((tab) => tab.id === pack.id)).toHaveLength(1);
    expect(activeLogTab(active, config.defaultId, true).id).toBe(pack.id);
    saveLogTabs(server, { tabs: [{ ...loot, hidden: true }], defaultId: loot.id });
    expect(loadLogTabs(server, "alpha").config.defaultId).toBe("");
    saveLogTabs(server, { tabs: [], defaultId: loot.id });
    expect(loadLogTabs(server, "alpha").config).toEqual(DEFAULT_LOG_TABS);
  });

  it("只选择动态规则包作为默认项，无需先编辑分栏列表", () => {
    saveLogTabs(server, { ...DEFAULT_LOG_TABS, defaultId: pack.id });
    const { config } = loadLogTabs(server, "alpha");
    expect(activeLogTab(availableLogTabs(config, [pack]), config.defaultId, false)).toEqual(pack);
  });

  it("损坏数据、重复项、空规则和存储不可用时仍有内置分栏", () => {
    saveLogTabs(server, { tabs: [...DEFAULT_LOG_TABS.tabs.map((tab) => ({ ...tab, hidden: true })),
      { ...loot, keywords: " ， - " }, { id: "all", label: "重复" }], defaultId: "" });
    expect(loadLogTabs(server, "alpha").config.tabs.filter((tab) => !tab.hidden).map((tab) => tab.id)).toEqual(["all"]);
    vi.spyOn(localStorage, "getItem").mockReturnValue("{");
    expect(loadLogTabs(server, "alpha").config).toEqual(DEFAULT_LOG_TABS);
    vi.stubGlobal("localStorage", undefined);
    expect(saveLogTabs(server, DEFAULT_LOG_TABS)).toBe(false);
    expect(loadLogTabs(server, "alpha").config).toEqual(DEFAULT_LOG_TABS);
  });
});

describe("日志分栏逐行过滤", () => {
  const custom = createLogFilter(keywordTerms(loot.keywords), "keywords");
  const line: LogLine = {
    time: "10:11:12", level: "chat", seq: 9, eid: 25,
    text: "广告\r\n§a奖§b励 钻石\r\n奖励 经验\r\n&6Loot 金币\r\n掉落 铁",
  };

  it("按纯文本任一词命中，排除只影响本行，保留色码、序号和原始日志", () => {
    const [filtered] = custom([Object.freeze(line)]);
    expect(filtered).toMatchObject({
      time: line.time, seq: 9, eid: 25, level: "chat",
      text: "§a奖§b励 钻石\n&6Loot 金币\n掉落 铁", plain: "奖励 钻石\nLoot 金币\n掉落 铁",
    });
    expect(custom([line])[0]).toBe(filtered);
    expect(line.text).toContain("广告");
    expect(createLogFilter([])([line])[0]).toBe(line);
  });

  it("原搜索对整条记录取交集，跨行命中保留整条，任一行命中排除词就整条排除", () => {
    expect(createLogFilter(["奖励", "金币"])([line])[0]).toBe(line);
    expect(createLogFilter(["奖励", "-广告"])([line])).toEqual([]);
    expect(createLogFilter(["-经验"])([line])).toEqual([]);
  });

  it("自定义分栏先逐行筛选，再对剩余记录整体搜索", () => {
    const scoped = custom([line]);
    expect(createLogFilter(["奖励", "金币", "-广告"])(scoped)[0]).toBe(scoped[0]);
    expect(createLogFilter(["loot", "金币", "-铁"])(scoped)).toEqual([]);
    expect(createLogFilter(["经验"])(scoped)).toEqual([]);
  });

  it("正则元字符只按字面量匹配，完整命中时复用原行和可点击片段", () => {
    const rich = { time: "", text: ".*奖励", segments: [{ text: ".*奖励", hover: "详情" }] };
    const literal = createLogFilter(keywordTerms(".*"), "keywords");
    expect(literal([line, rich])).toEqual([rich]);
    expect(custom([rich])[0]).toBe(rich);
  });

  it("多行片段只保留对应的点击和样式，无法对齐时丢弃失配的点击动作", () => {
    const click = { action: "suggest_command", value: "/reward" };
    const rich = {
      time: "", text: "广告\n§6奖励\n尾行", segments: [
        { text: "广告\n", click: { action: "run_command", value: "/other" } },
        { text: "奖励\n尾行", color: "gold", hover: "详情", click },
      ],
    };
    expect(custom([rich])[0].segments).toEqual([{ text: "奖励", color: "gold", hover: "详情", click }]);
    expect(custom([{ ...rich, segments: [{ text: "广告", click }] }])[0].segments).toBeUndefined();
  });

  it("规则包改写后按显示文本搜索", () => {
    const rewritten = applyRulePackLogView([line], {
      id: "demo", label: "测试", include: ["掉落"], rewrite: [{ match: "掉落 (.+)", to: "收获 $1" }],
    }, "user");
    expect(createLogFilter(["收获", "铁"])(rewritten)[0].text).toBe("收获 铁");
    expect(createLogFilter(["掉落"])(rewritten)).toEqual([]);
  });
});
