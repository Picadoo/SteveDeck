export type HealConnStatus = "disconnected" | "connecting" | "online" | "error";
export type HealAction = "none" | "wait" | "kick" | "sync" | "rebuild";

export interface HealState {
  userClosed: boolean;
  status: HealConnStatus;
  engineHealthy: boolean;
  socketExists: boolean;
  socketConnected: boolean;
  /** socket.io 是否仍会自动重连（Manager active 状态） */
  socketActive: boolean;
}

/**
 * 根据「UI 状态 + 引擎 /health 探测结果 + socket.io 传输层状态」决定自愈动作：
 * - none: 无需动作（在线且已连，或用户主动断开）
 * - wait: 引擎尚未就绪且 socket.io 仍在自动重试
 * - sync: socket 已连但 UI 状态落后（如恢复后状态未同步），直接同步为 online
 * - kick: 主动触发 socket.connect() 唤醒冻结的传输/定时器
 * - rebuild: 无损重建 socket（保留日志与机器人列表）
 */
export function decideHealAction(s: HealState): HealAction {
  if (s.userClosed || s.status === "disconnected") return "none";
  if (s.status === "online" && s.socketConnected) return "none";
  if (!s.engineHealthy) {
    if (!s.socketExists) return "wait";
    return s.socketActive ? "wait" : "kick";
  }
  if (s.socketConnected) return "sync";
  if (!s.socketExists) return "rebuild";
  return "kick";
}
