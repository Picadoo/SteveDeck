import { describe, expect, it } from "vitest";
import type { LogLine, RulePackLogView } from "@mcbot/protocol";
import { applyRulePackLogView } from "./rulePackLogFilter";

const makeLine = (text: string, level: LogLine["level"] = "chat", seq = 1): LogLine => ({
  time: "12:00:00",
  text,
  level,
  seq,
});

describe("applyRulePackLogView", () => {
  const view: RulePackLogView = {
    id: "loot",
    label: "战利品",
    keepErrors: true,
    exclude: ["公告", "广播"],
    include: ["^\\[系统\\]\\s*获得\\[(.+?)\\]\\s*x(\\d+)", "^恭喜\\s*{username}\\s*"],
    rewrite: [{ match: "^\\[系统\\]\\s*获得\\[(.+?)\\]\\s*x(\\d+)", to: "[收获] $1 × $2" }],
    dedupe: true,
  };

  it("支持 include/exclude 过滤、{username} 占位、以及 rewrite 改写", () => {
    const logs: LogLine[] = [
      makeLine("§7[公告] 全服公告：休息一下", "chat", 1),
      makeLine("§e恭喜 Player.One 抽出稀有道具", "chat", 2),
      makeLine("§e恭喜 OtherUser 抽出稀有道具", "chat", 3),
      makeLine("§a[系统] 获得[宝石原石] x5", "chat", 4),
      makeLine("普通路人聊天信息", "chat", 5),
      makeLine("断线重连异常", "error", 6),
    ];

    const out = applyRulePackLogView(logs, view, "Player.One");
    expect(out.map((l) => l.text)).toEqual([
      "§e恭喜 Player.One 抽出稀有道具",
      "[收获] 宝石原石 × 5",
      "断线重连异常",
    ]);
  });

  it("开启 dedupe 时连续重复日志自动折叠计数", () => {
    const logs: LogLine[] = [
      makeLine("[系统] 获得[金币] x10", "chat", 1),
      makeLine("[系统] 获得[金币] x10", "chat", 2),
      makeLine("[系统] 获得[金币] x10", "chat", 3),
    ];

    const out = applyRulePackLogView(logs, view, "Steve");
    expect(out).toHaveLength(1);
    expect(out[0].text).toBe("[收获] 金币 × 10（重复 3 次）");
  });

  it("含非法正则时安全跳过而不抛错", () => {
    const broken: RulePackLogView = {
      id: "broken",
      label: "坏规则",
      include: ["[unclosed"],
    };
    const out = applyRulePackLogView([makeLine("hello", "chat", 1)], broken, "Steve");
    expect(out).toHaveLength(1);
  });
});
