import { describe, expect, it } from "vitest";
import {
  DEFAULT_VIEWER_OVERLAY_CONFIG,
  VIEWER_OVERLAY_PRESETS,
  appendOverlayLines,
  detectViewerOverlayPreset,
  filterOverlayLinesByChannels,
  pruneExpiredOverlayLines,
  sanitizeViewerOverlayConfig,
  type FloatOverlayLine,
} from "./viewerOverlayConfig";

describe("viewerOverlayConfig", () => {
  it("默认采用精简模式以减少遮挡 3D 视野", () => {
    expect(DEFAULT_VIEWER_OVERLAY_CONFIG).toEqual({
      chatEnabled: true,
      chatMaxLines: 2,
      chatDurationSec: 4,
      chatMaxWidthPct: 60,
      chatSize: "xs",
      chatChannels: { chat: true, actionbar: false, error: true },
      showHud: true,
      showTargetBar: true,
    });
  });

  it("sanitizeViewerOverlayConfig 能处理异常输入并裁剪越界数值", () => {
    expect(sanitizeViewerOverlayConfig(null)).toEqual(DEFAULT_VIEWER_OVERLAY_CONFIG);
    expect(sanitizeViewerOverlayConfig("bad")).toEqual(DEFAULT_VIEWER_OVERLAY_CONFIG);
    expect(sanitizeViewerOverlayConfig([])).toEqual(DEFAULT_VIEWER_OVERLAY_CONFIG);

    const sanitized = sanitizeViewerOverlayConfig({
      chatEnabled: false,
      chatMaxLines: 99,
      chatDurationSec: 0,
      chatMaxWidthPct: 120,
      chatSize: "huge",
      chatChannels: { actionbar: true },
      showHud: "yes",
      showTargetBar: false,
    });

    expect(sanitized).toEqual({
      chatEnabled: false,
      chatMaxLines: 6,
      chatDurationSec: 2,
      chatMaxWidthPct: 90,
      chatSize: "xs",
      chatChannels: { chat: true, actionbar: true, error: true },
      showHud: true,
      showTargetBar: false,
    });

    const lowClamp = sanitizeViewerOverlayConfig({
      chatMaxLines: -5,
      chatDurationSec: 4.6,
      chatMaxWidthPct: 10,
      chatSize: "md",
    });
    expect(lowClamp.chatMaxLines).toBe(1);
    expect(lowClamp.chatDurationSec).toBe(5);
    expect(lowClamp.chatMaxWidthPct).toBe(40);
    expect(lowClamp.chatSize).toBe("md");
  });

  it("detectViewerOverlayPreset 可准确识别预设与自定义配置", () => {
    expect(detectViewerOverlayPreset(VIEWER_OVERLAY_PRESETS.clean)).toBe("clean");
    expect(
      detectViewerOverlayPreset({
        ...VIEWER_OVERLAY_PRESETS.full,
        chatEnabled: false,
        showHud: false,
      }),
    ).toBe("clean");
    expect(detectViewerOverlayPreset(VIEWER_OVERLAY_PRESETS.compact)).toBe("compact");
    expect(detectViewerOverlayPreset(VIEWER_OVERLAY_PRESETS.full)).toBe("full");

    expect(
      detectViewerOverlayPreset({
        ...VIEWER_OVERLAY_PRESETS.compact,
        chatMaxLines: 3,
      }),
    ).toBeNull();
    expect(
      detectViewerOverlayPreset({
        ...VIEWER_OVERLAY_PRESETS.clean,
        showTargetBar: false,
      }),
    ).toBeNull();
  });

  it("appendOverlayLines 会替换旧 actionbar 并保留 chat/error 且严格限制行数", () => {
    const initial: FloatOverlayLine[] = [
      { seq: 1, text: "hello", level: "chat", bornAt: 1000 },
      { seq: 2, text: "HP 10/10", level: "actionbar", bornAt: 1100 },
    ];
    const next = appendOverlayLines(
      initial,
      [
        { seq: 3, text: "HP 9/10", level: "actionbar", bornAt: 1200 },
        { seq: 4, text: "timeout", level: "error", bornAt: 1300 },
      ],
      3,
    );

    expect(next).toEqual([
      { seq: 1, text: "hello", level: "chat", bornAt: 1000 },
      { seq: 3, text: "HP 9/10", level: "actionbar", bornAt: 1200 },
      { seq: 4, text: "timeout", level: "error", bornAt: 1300 },
    ]);

    const trimmed = appendOverlayLines(next, [{ seq: 5, text: "world", level: "chat", bornAt: 1400 }], 2);
    expect(trimmed.map((l) => l.seq)).toEqual([4, 5]);
  });

  it("pruneExpiredOverlayLines 在未过期时保持原引用，过期后精确清理", () => {
    const lines: FloatOverlayLine[] = [
      { seq: 1, text: "a", level: "chat", bornAt: 1000 },
      { seq: 2, text: "b", level: "error", bornAt: 3500 },
    ];

    expect(pruneExpiredOverlayLines(lines, 4500, 4000)).toBe(lines);
    const pruned = pruneExpiredOverlayLines(lines, 5000, 4000);
    expect(pruned).toEqual([{ seq: 2, text: "b", level: "error", bornAt: 3500 }]);
  });

  it("filterOverlayLinesByChannels 在渠道全开时保持原引用，关闭某渠道后立即过滤对应行", () => {
    const lines: FloatOverlayLine[] = [
      { seq: 1, text: "hi", level: "chat", bornAt: 1000 },
      { seq: 2, text: "HP 10", level: "actionbar", bornAt: 1100 },
      { seq: 3, text: "err", level: "error", bornAt: 1200 },
    ];

    expect(filterOverlayLinesByChannels(lines, { chat: true, actionbar: true, error: true })).toBe(lines);
    expect(filterOverlayLinesByChannels(lines, { chat: true, actionbar: false, error: true })).toEqual([
      { seq: 1, text: "hi", level: "chat", bornAt: 1000 },
      { seq: 3, text: "err", level: "error", bornAt: 1200 },
    ]);
  });
});
