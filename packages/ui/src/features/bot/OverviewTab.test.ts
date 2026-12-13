import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TabListCard } from "./OverviewTab";
import { sameTabPage, tabPlayerPage, type TabPlayers } from "./tabList";

vi.mock("@/lib/engine", () => ({ cmd: {} }));
vi.mock("@/store/useStore", () => ({ useStore: () => "dark" }));

function players(count: number): TabPlayers {
  return Array.from({ length: count }, (_, index) => {
    const name = `Player${index + 1}`;
    return { name, display: name };
  });
}

function renderTab(playersDisplay?: TabPlayers, header?: string | null, footer?: string | null) {
  const serverText = header === undefined && footer === undefined
    ? undefined
    : { world: null, bossBars: [], tablistHeader: header ?? null, tablistFooter: footer ?? null };
  return renderToStaticMarkup(createElement(TabListCard, { serverText, playersDisplay }));
}

function playerLabels(html: string) {
  return Array.from(html.matchAll(/<li\b[^>]*>(.*?)<\/li>/gs), ([, label]) => label.replace(/<[^>]+>/g, ""));
}

describe("概览 Tab 列表", () => {
  it("没有 serverText 时按原顺序展示超过 12 名普通玩家，包含末项", () => {
    const roster = players(37);
    const html = renderTab(roster);
    expect(html).toContain("在线玩家 · 37");
    expect(playerLabels(html)).toEqual(roster.map(({ name }) => name));
    expect(html).toContain("overflow-y-auto");
    expect(html).not.toContain("下一页");
  });

  it("没有表头时仍先显示玩家再显示表尾", () => {
    const html = renderTab(players(13), null, "服务器公告");
    expect(playerLabels(html)[12]).toBe("Player13");
    expect(html.indexOf("服务器公告")).toBeGreaterThan(html.indexOf("Player13"));
  });

  it("按表头、玩家、表尾排列，保留颜色、换行和长文本，昵称下可直接读取原名", () => {
    const longText = "A".repeat(180);
    const html = renderTab([
      { name: "River", display: `§a昵称\n${longText}` },
      { name: "Leaf", display: "§bLeaf" },
      { name: "Snow", display: "" },
      { name: "Rain", display: "§c   §r" },
    ], `表头\n${longText}`, `表尾\n${longText}`);
    expect(html).toContain(`表头\n${longText}`);
    expect(html.indexOf("昵称")).toBeGreaterThan(html.indexOf("表头"));
    expect(html.indexOf("表尾")).toBeGreaterThan(html.indexOf("Rain"));
    expect(html).toContain(`表尾\n${longText}`);
    expect(playerLabels(html)).toEqual([`昵称\n${longText}River`, "Leaf", "Snow", "Rain"]);
    expect(html).toContain("color:");
    expect(html).toContain("whitespace-pre-wrap");
    expect(html).toContain("[overflow-wrap:anywhere]");
    expect(html).not.toContain("truncate");
  });

  it("允许单独显示表头或表尾，区分未知人数和空名单，没有内容时隐藏卡片", () => {
    expect(renderTab(undefined, "欢迎")).toContain("欢迎");
    expect(renderTab(undefined, "欢迎")).not.toContain("在线玩家");
    expect(renderTab([], null, "维护中")).toContain("维护中");
    expect(renderTab([], null, "维护中")).toContain("在线玩家 · 0");
    expect(renderTab([])).toBe("");
    expect(renderTab()).toBe("");
  });

  it("大名单显示全量人数，只渲染当前页，所有页拼接后包含每一项", () => {
    const roster = players(205);
    const html = renderTab(roster);
    expect(html).toContain("在线玩家 · 205");
    expect(html).toContain("1 / 3");
    expect(html).toContain('aria-label="末页"');
    expect(playerLabels(html)).toEqual(roster.slice(0, 100).map(({ name }) => name));
    const pages = [0, 1, 2].map((page) => tabPlayerPage(roster, page).rows);
    expect(pages.flat()).toEqual(roster);
    expect(pages[2][4].name).toBe("Player205");
  });

  it("渲染首页不读取下一页的玩家数据", () => {
    const roster = players(101);
    const readNextPage = vi.fn(() => ({ name: "Player101", display: "Player101" }));
    Object.defineProperty(roster, 100, { get: readNextPage });
    expect(renderTab(roster)).toContain("在线玩家 · 101");
    expect(readNextPage).not.toHaveBeenCalled();
  });

  it("列表缩短后回到最后一个有效页，整页边界不产生空白页", () => {
    const shrunk = tabPlayerPage(players(200), 2);
    expect(shrunk.page).toBe(1);
    expect(shrunk.pageCount).toBe(2);
    expect(shrunk.rows[99].name).toBe("Player200");
    expect(tabPlayerPage([], 1)).toEqual({ page: 0, pageCount: 0, rows: [] });
  });

  it("轮询返回新对象或仅其他页变化时复用当前页，翻页读取最新数据", () => {
    const first = tabPlayerPage(players(205), 0);
    const refreshed = players(205);
    refreshed[204].display = "新称号";
    expect(sameTabPage(first, tabPlayerPage(refreshed, 0))).toBe(true);
    expect(tabPlayerPage(refreshed, 2).rows[4].display).toBe("新称号");
    refreshed[99].display = "另一称号";
    expect(sameTabPage(first, tabPlayerPage(refreshed, 0))).toBe(false);
    expect(sameTabPage(first, tabPlayerPage(players(99), 0))).toBe(false);
    expect(sameTabPage(first, tabPlayerPage(players(100).reverse(), 0))).toBe(false);
    const renamed = [{ name: "新玩家", display: "Player1" }, ...first.rows.slice(1)];
    expect(sameTabPage(first, tabPlayerPage(renamed, 0))).toBe(false);
  });
});
