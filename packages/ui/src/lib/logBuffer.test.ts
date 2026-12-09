/* 日志入库单测：滑动窗口/seq 单调/eid 去重/历史合并/plain 洗色缓存——挂机刷屏时 UI 最热的路径。 */
import { describe, it, expect } from "vitest";
import { mergeLogHistory, pushLogLine, pushLogLines } from "./logBuffer";
import type { LogLine } from "@mcbot/protocol";

const line = (text: string, eid?: number): LogLine => (eid !== undefined ? { text, eid } : { text }) as LogLine;

describe("pushLogLine", () => {
  it("未满时追加，不改原数组", () => {
    const prev: LogLine[] = [];
    const next = pushLogLine(prev, line("a"), 3);
    expect(next.length).toBe(1);
    expect(prev.length).toBe(0);
    expect(next[0].text).toBe("a");
  });

  it("满窗后滑动左移：丢最旧、保持上限", () => {
    let buf: LogLine[] = [];
    for (const t of ["1", "2", "3", "4", "5"]) buf = pushLogLine(buf, line(t), 3);
    expect(buf.map((l) => l.text)).toEqual(["3", "4", "5"]);
  });

  it("seq 单调递增（跨窗口滑动仍不重复），给 React 当稳定 key", () => {
    let buf: LogLine[] = [];
    for (let i = 0; i < 10; i++) buf = pushLogLine(buf, line(String(i)), 3);
    const seqs = buf.map((l) => l.seq!);
    expect(seqs[0] < seqs[1] && seqs[1] < seqs[2]).toBe(true);
    const more = pushLogLine(buf, line("x"), 3);
    expect(more[2].seq!).toBeGreaterThan(seqs[2]);
  });

  it("入库时缓存洗色 plain（过滤热路径不再现场重洗）", () => {
    const l = pushLogLine([], line("§a金币§r +100"), 3)[0];
    expect(l.plain).toBe("金币 +100");
  });
});

describe("pushLogLines", () => {
  it("批量入库：单次合并、保留上限并单调赋 seq 与 plain", () => {
    const initial = pushLogLines([], [line("1"), line("2")], 3);
    expect(initial.map((l) => l.text)).toEqual(["1", "2"]);
    const next = pushLogLines(initial, [line("§b3"), line("§c4")], 3);
    expect(next.map((l) => l.text)).toEqual(["2", "§b3", "§c4"]);
    expect(next[1].plain).toBe("3");
    expect(next[2].plain).toBe("4");
    expect(next[0].seq! < next[1].seq! && next[1].seq! < next[2].seq!).toBe(true);
  });

  it("单批超过上限时仅保留最新 max 条", () => {
    const out = pushLogLines([line("old")], [line("a"), line("b"), line("c"), line("d")], 2);
    expect(out.map((l) => l.text)).toEqual(["c", "d"]);
  });

  it("按 eid 去重：重复 eid 不重复追加", () => {
    const initial = pushLogLines([], [line("first", 10), line("second", 11)], 5);
    expect(pushLogLine(initial, line("dup", 11), 5)).toBe(initial);
    const next = pushLogLines(initial, [line("dup-10", 10), line("third", 12), line("dup-12", 12)], 5);
    expect(next.map((l) => [l.eid, l.text])).toEqual([
      [10, "first"],
      [11, "second"],
      [12, "third"],
    ]);
  });
});

describe("mergeLogHistory", () => {
  it("首次打开页面（prev 为空）时写入引擎历史日志并赋 seq/plain", () => {
    const out = mergeLogHistory([], [line("§e断开连接", 1), line("将在 5 秒后重连", 2)], 10);
    expect(out.map((l) => l.text)).toEqual(["§e断开连接", "将在 5 秒后重连"]);
    expect(out[0].plain).toBe("断开连接");
    expect(typeof out[0].seq).toBe("number");
  });

  it("重连回放重叠历史时保留既有对象与 seq，仅追加新增后台日志", () => {
    const prev = pushLogLines([], [line("a", 1), line("b", 2)], 10);
    const same = mergeLogHistory(prev, [line("a", 1), line("b", 2)], 10);
    expect(same).toBe(prev);

    const merged = mergeLogHistory(prev, [line("b", 2), line("c", 3), line("d", 4)], 10);
    expect(merged.map((l) => [l.eid, l.text])).toEqual([
      [1, "a"],
      [2, "b"],
      [3, "c"],
      [4, "d"],
    ]);
    expect(merged[0]).toBe(prev[0]);
    expect(merged[1]).toBe(prev[1]);
  });

  it("实时日志先于历史回放到达的竞态下，按 eid 有序插入并遵守窗口上限", () => {
    const prev = pushLogLines([], [line("a", 1), line("live", 5)], 4);
    const merged = mergeLogHistory(prev, [line("a", 1), line("bg-2", 2), line("bg-3", 3), line("bg-4", 4)], 4);
    expect(merged.map((l) => [l.eid, l.text])).toEqual([
      [2, "bg-2"],
      [3, "bg-3"],
      [4, "bg-4"],
      [5, "live"],
    ]);
  });
});
