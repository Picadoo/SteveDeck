import type { BotSummary } from "@mcbot/protocol";
import type { ClientWindow } from "@/store/useStore";

export function selectManualWindow(
  windows: Record<string, ClientWindow | null>,
  bot: Pick<BotSummary, "id" | "username">,
): ClientWindow | null {
  const win = windows[bot.id] ?? windows[bot.username];
  if (!win || (win.automated ?? !!win.automatedBy)) return null;
  return win;
}
