import { describe, it, expect } from "vitest";
import { decideHealAction, type HealState } from "./connectHeal";

function state(patch: Partial<HealState> = {}): HealState {
  return {
    userClosed: false,
    status: "connecting",
    engineHealthy: true,
    socketExists: true,
    socketConnected: false,
    socketActive: true,
    ...patch,
  };
}

describe("decideHealAction", () => {
  it("用户主动断开或处于 disconnected 时不得自愈复活", () => {
    expect(decideHealAction(state({ userClosed: true }))).toBe("none");
    expect(decideHealAction(state({ userClosed: true, engineHealthy: true, socketConnected: false }))).toBe("none");
    expect(decideHealAction(state({ status: "disconnected", engineHealthy: true }))).toBe("none");
  });

  it("已在线且 socket 已连接时不做动作", () => {
    expect(decideHealAction(state({ status: "online", socketConnected: true }))).toBe("none");
    expect(decideHealAction(state({ status: "online", engineHealthy: false, socketConnected: true }))).toBe("none");
  });

  it("引擎不可达时根据 socket 重连状态决定 wait 或 kick", () => {
    expect(decideHealAction(state({ engineHealthy: false, socketExists: false, socketActive: false }))).toBe("wait");
    expect(decideHealAction(state({ engineHealthy: false, socketExists: true, socketActive: true }))).toBe("wait");
    expect(decideHealAction(state({ engineHealthy: false, socketExists: true, socketActive: false }))).toBe("kick");
  });

  it("引擎健康且 socket 实际已连但 UI 状态落后时直接 sync", () => {
    expect(decideHealAction(state({ status: "connecting", engineHealthy: true, socketConnected: true }))).toBe("sync");
    expect(decideHealAction(state({ status: "error", engineHealthy: true, socketConnected: true }))).toBe("sync");
  });

  it("引擎健康但无 socket 实例时重建", () => {
    expect(decideHealAction(state({ status: "connecting", engineHealthy: true, socketExists: false }))).toBe(
      "rebuild",
    );
    expect(decideHealAction(state({ status: "error", engineHealthy: true, socketExists: false }))).toBe("rebuild");
  });

  it("引擎健康但 socket 未连上（如从后台冻结恢复卡死）时主动 kick", () => {
    expect(
      decideHealAction(state({ status: "connecting", engineHealthy: true, socketExists: true, socketConnected: false })),
    ).toBe("kick");
    expect(
      decideHealAction(state({ status: "online", engineHealthy: true, socketExists: true, socketConnected: false })),
    ).toBe("kick");
  });

  it("首次连接失败后引擎恢复可从 error 自动触发恢复", () => {
    expect(
      decideHealAction(
        state({ status: "error", engineHealthy: true, socketExists: true, socketConnected: false, socketActive: false }),
      ),
    ).toBe("kick");
    expect(
      decideHealAction(state({ status: "error", engineHealthy: true, socketExists: false, socketConnected: false })),
    ).toBe("rebuild");
  });
});
