import type { Observation } from "@mcbot/protocol";

export type TabPlayers = NonNullable<Observation["playersDisplay"]>;
const PAGE_SIZE = 100;

export function tabPlayerPage(players: TabPlayers, requestedPage: number) {
  const pageCount = Math.ceil(players.length / PAGE_SIZE);
  const page = Math.max(0, Math.min(requestedPage, pageCount - 1));
  const start = page * PAGE_SIZE;
  const rows = pageCount > 1 ? players.slice(start, start + PAGE_SIZE) : players;
  return { page, pageCount, rows };
}

export function sameTabPage(previous: { rows: TabPlayers }, next: { rows: TabPlayers }) {
  if (previous.rows === next.rows) return true;
  if (previous.rows.length !== next.rows.length) return false;
  return previous.rows.every(({ name, display }, index) =>
    name === next.rows[index].name && display === next.rows[index].display,
  );
}
