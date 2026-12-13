import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Boxes, RefreshCw, Search } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Button, Input } from "@/components/ui/primitives";
import McText from "@/components/McText";
import { cnMob } from "@/lib/mobNames";
import { mcPlain } from "@/lib/format";
import { cmd } from "@/lib/engine";
import { useStore } from "@/store/useStore";
import { cn } from "@/lib/cn";
import type { BotSummary } from "@mcbot/protocol";

export type NearbyTab = "npc" | "container";

type NpcItem = {
  id: number;
  type: string;
  name: string | null;
  nameRaw?: string | null;
  realPlayer?: boolean;
  isHologram?: boolean;
  distance: number;
};

type ContainerItem = {
  x: number;
  y: number;
  z: number;
  name: string;
  distance: number;
};

/** 快捷附近交互弹窗（右上角/3D 画面内小图标唤起）：不切出当前页面也不关闭 3D 视角。 */
export default function NearbyInteractModal({
  bot,
  open,
  initialTab,
  onClose,
}: {
  bot: BotSummary;
  open: boolean;
  initialTab: NearbyTab;
  onClose: () => void;
}) {
  const pushToast = useStore((s) => s.pushToast);
  const setWindow = useStore((s) => s.setWindow);

  const [tab, setTab] = useState<NearbyTab>(initialTab);
  const [query, setQuery] = useState("");
  const [npcs, setNpcs] = useState<NpcItem[] | null>(null);
  const [containers, setContainers] = useState<ContainerItem[] | null>(null);
  const [showHolo, setShowHolo] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [actingKey, setActingKey] = useState<string | null>(null);
  const botIdRef = useRef(bot.id);
  botIdRef.current = bot.id;
  const openRef = useRef(open);
  openRef.current = open;
  const modalGenRef = useRef(0);
  const scanSeqRef = useRef(0);

  useEffect(() => {
    modalGenRef.current += 1;
    scanSeqRef.current += 1;
    setNpcs(null);
    setContainers(null);
    setQuery("");
    setShowHolo(false);
    setScanning(false);
    setActingKey(null);
  }, [bot.id]);

  useEffect(() => {
    modalGenRef.current += 1;
    scanSeqRef.current += 1;
    setActingKey(null);
    setScanning(false);
    if (open) {
      setTab(initialTab);
    }
  }, [open, initialTab]);

  const runScan = useCallback(
    async (targetTab: NearbyTab) => {
      if (!bot.online) return;
      const myBotId = bot.id;
      const myGen = modalGenRef.current;
      const mySeq = ++scanSeqRef.current;
      setScanning(true);
      try {
        if (targetTab === "npc") {
          const r = await cmd.moduleAction<NpcItem[]>(myBotId, "npc", "scan");
          if (botIdRef.current !== myBotId || modalGenRef.current !== myGen || scanSeqRef.current !== mySeq) return;
          if (r.ok) setNpcs(r.data ?? []);
          else pushToast(r.error || "扫描附近 NPC 失败", "error");
        } else {
          const r = await cmd.moduleAction<ContainerItem[]>(myBotId, "container", "scan");
          if (botIdRef.current !== myBotId || modalGenRef.current !== myGen || scanSeqRef.current !== mySeq) return;
          if (r.ok) setContainers(r.data ?? []);
          else pushToast(r.error || "扫描附近容器失败", "error");
        }
      } finally {
        if (modalGenRef.current === myGen && scanSeqRef.current === mySeq) {
          setScanning(false);
        }
      }
    },
    [bot.id, bot.online, pushToast],
  );

  useEffect(() => {
    if (!open || !bot.online) return;
    void runScan(tab);
  }, [open, tab, bot.online, runScan]);

  const q = query.trim().toLowerCase();

  const { realNpcs, holos } = useMemo(() => {
    const list = npcs ?? [];
    const matched = q
      ? list.filter((n) => {
          const plain = mcPlain(n.nameRaw || n.name || "").toLowerCase();
          const mob = cnMob(n.type).toLowerCase();
          return plain.includes(q) || mob.includes(q) || n.type.toLowerCase().includes(q);
        })
      : list;
    return {
      realNpcs: matched.filter((n) => !n.isHologram),
      holos: matched.filter((n) => n.isHologram),
    };
  }, [npcs, q]);

  const filteredContainers = useMemo(() => {
    const list = containers ?? [];
    if (!q) return list;
    return list.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        `${c.x},${c.y},${c.z}`.includes(q),
    );
  }, [containers, q]);

  async function interactNpc(n: NpcItem) {
    const key = `npc:${n.id}`;
    if (actingKey) return;
    const myBotId = bot.id;
    const myGen = modalGenRef.current;
    setActingKey(key);
    onClose();
    pushToast("走过去并交互…", "info");
    try {
      const r = await cmd.moduleAction(myBotId, "npc", "interact", { id: n.id }, 20000);
      if (botIdRef.current !== myBotId) return;
      if (!r.ok) pushToast(r.error || "交互失败", "error");
    } finally {
      if (modalGenRef.current === myGen) setActingKey(null);
    }
  }

  async function openContainer(c: ContainerItem) {
    const key = `box:${c.x},${c.y},${c.z}`;
    if (actingKey) return;
    const myBotId = bot.id;
    const myGen = modalGenRef.current;
    setActingKey(key);
    pushToast("正在走过去并打开…", "info");
    try {
      const previous = useStore.getState().windows[myBotId];
      const r = await cmd.window.openAt(myBotId, c.x, c.y, c.z);
      if (botIdRef.current !== myBotId) return;
      if (r.ok && r.data) {
        if (previous === useStore.getState().windows[myBotId]) setWindow(myBotId, r.data);
        if (modalGenRef.current === myGen && openRef.current) onClose();
      } else {
        pushToast(r.error || "打开失败", "error");
      }
    } finally {
      if (modalGenRef.current === myGen) setActingKey(null);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`${bot.username} · 附近交互与容器`}
      size="lg"
      zIndexClass="z-[55]"
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex overflow-hidden rounded-lg border border-border text-xs">
            <button
              type="button"
              onClick={() => setTab("npc")}
              className={cn(
                "flex items-center gap-1.5 px-3 py-1.5 transition-colors",
                tab === "npc" ? "bg-accent/15 font-medium text-accent" : "text-muted hover:text-fg",
              )}
            >
              <Search className="h-3.5 w-3.5" /> NPC / 生物
            </button>
            <button
              type="button"
              onClick={() => setTab("container")}
              className={cn(
                "flex items-center gap-1.5 border-l border-border px-3 py-1.5 transition-colors",
                tab === "container" ? "bg-accent/15 font-medium text-accent" : "text-muted hover:text-fg",
              )}
            >
              <Boxes className="h-3.5 w-3.5" /> 容器 / 箱子
            </button>
          </div>
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tab === "npc" ? "搜索名称 / 生物类型…" : "搜索箱子名称 / 坐标…"}
            className="h-8 min-w-36 flex-1 text-xs"
          />
          <Button size="sm" variant="secondary" disabled={!bot.online || scanning} onClick={() => void runScan(tab)}>
            <RefreshCw className={cn("h-3.5 w-3.5", scanning && "animate-spin")} />
            {scanning ? "扫描中…" : "重新扫描"}
          </Button>
        </div>

        {!bot.online ? (
          <p className="rounded-lg border border-border bg-surface-2/40 py-6 text-center text-xs text-muted">
            机器人当前离线，上线后可扫描附近 32 格实体与容器。
          </p>
        ) : tab === "npc" ? (
          npcs === null ? (
            <p className="py-6 text-center text-xs text-muted">{scanning ? "正在扫描附近 NPC / 生物…" : "点击重新扫描"}</p>
          ) : realNpcs.length === 0 && holos.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted">
              {q ? "没有匹配的 NPC / 生物" : "附近 32 格没有 NPC / 生物"}
            </p>
          ) : (
            <div className="max-h-[54vh] space-y-1.5 overflow-y-auto pr-0.5">
              {realNpcs.slice(0, 30).map((n) => (
                <div
                  key={n.id}
                  className="flex items-center justify-between gap-2 rounded-lg bg-surface-2/50 px-3 py-2 text-sm"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium">
                      <McText text={n.nameRaw || n.name || cnMob(n.type)} />
                    </span>
                    {n.realPlayer ? (
                      <span className="shrink-0 rounded bg-success/15 px-1 text-[10px] text-success">真人</span>
                    ) : n.type === "player" ? (
                      <span className="shrink-0 rounded bg-warning/15 px-1 text-[10px] text-warning">NPC</span>
                    ) : (
                      n.name && <span className="shrink-0 rounded bg-surface px-1 text-[10px] text-muted">{cnMob(n.type)}</span>
                    )}
                    <span className="shrink-0 text-[11px] text-muted">{n.distance}m</span>
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!!actingKey}
                    onClick={() => void interactNpc(n)}
                  >
                    交互
                  </Button>
                </div>
              ))}
              {realNpcs.length === 0 && (
                <p className="py-2 text-xs text-muted">附近没有可交互的 NPC / 生物（全息文字已折叠）</p>
              )}
              {holos.length > 0 && (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setShowHolo((v) => !v)}
                    className="text-[11px] text-muted hover:text-fg"
                  >
                    🪧 全息文字 {holos.length} 个 · {showHolo ? "收起" : "展开"}
                  </button>
                  {showHolo && (
                    <div className="mt-1.5 space-y-1">
                      {holos.slice(0, 40).map((n) => (
                        <div
                          key={n.id}
                          className="flex items-center gap-1.5 rounded bg-surface-2/30 px-2.5 py-1 text-[11px] text-muted"
                        >
                          <span className="min-w-0 truncate">
                            <McText text={n.nameRaw || n.name || cnMob(n.type)} />
                          </span>
                          <span className="ml-auto shrink-0">{n.distance}m</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        ) : (
          <div className="space-y-2">
            <p className="text-[11px] text-muted">
              服务器菜单可直接到底部聊天栏发 <code className="rounded bg-surface-2 px-1">/menu</code> 或{" "}
              <code className="rounded bg-surface-2 px-1">/bp</code>；实体箱子点「打开」会自动走过去开启。
            </p>
            {containers === null ? (
              <p className="py-6 text-center text-xs text-muted">{scanning ? "正在扫描附近容器…" : "点击重新扫描"}</p>
            ) : filteredContainers.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted">
                {q ? "没有匹配的容器" : "附近 32 格没有箱子 / 容器"}
              </p>
            ) : (
              <div className="max-h-[50vh] space-y-1.5 overflow-y-auto pr-0.5">
                {filteredContainers.slice(0, 24).map((c) => (
                  <div
                    key={`${c.x},${c.y},${c.z}`}
                    className="flex items-center justify-between gap-2 rounded-lg bg-surface-2/50 px-3 py-2 text-sm"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Boxes className="h-3.5 w-3.5 shrink-0 text-muted" />
                      <span className="truncate">{c.name}</span>
                      <span className="shrink-0 font-mono text-[10px] text-muted/80">
                        {c.x},{c.y},{c.z}
                      </span>
                      <span className="shrink-0 text-[11px] text-muted">{c.distance}m</span>
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!!actingKey}
                      onClick={() => void openContainer(c)}
                    >
                      打开
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
