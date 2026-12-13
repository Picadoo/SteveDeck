import { useMemo, useState } from "react";
import { Search, Boxes, Navigation, Square, MapPin } from "lucide-react";
import { Card, Button, Input } from "@/components/ui/primitives";
import { cmd } from "@/lib/engine";
import { useStore } from "@/store/useStore";
import Viewer from "./Viewer";
import ViewerModal from "./ViewerModal";
import SimKeys from "./SimKeys";
import { createViewerControls } from "./viewerControls";
import type { BotSummary } from "@mcbot/protocol";
import type { NearbyTab } from "./NearbyInteractModal";
import { memoBotTab } from "@/lib/memoBotTab";

/** 交互：实时视角 + 操控 + 前往坐标 + NPC/容器快捷交互。亲自上手操作机器人都在这里。 */
function LiveTab({
  bot,
  paused = false,
  onOpenNearby,
}: {
  bot: BotSummary;
  paused?: boolean;
  onOpenNearby?: (tab: NearbyTab) => void;
}) {
  const pushToast = useStore((s) => s.pushToast);
  const disabled = !bot.online;
  const [popout, setPopout] = useState(false);
  const [viewerWalk, setViewerWalk] = useState(false);
  const movement = useMemo(() => createViewerControls(states => void cmd.control.set(bot.id, states)), [bot.id]);
  const [xyz, setXyz] = useState({ x: "", y: "", z: "" });

  async function goto() {
    const x = Number(xyz.x),
      y = Number(xyz.y),
      z = Number(xyz.z);
    if (![x, y, z].every(Number.isFinite)) return pushToast("请输入有效坐标", "error");
    const r = await cmd.moduleAction(bot.id, "move", "goto", { x, y, z });
    if (r.ok) pushToast("出发前往…", "success");
    else pushToast(r.error || "寻路失败", "error");
  }

  return (
    <div className="space-y-4">
      {!popout ? (
        <Viewer
          bot={bot}
          paused={paused}
          onPopout={() => setPopout(true)}
          onMovement={movement.keys}
          onOpenNearby={onOpenNearby}
          onWalkChange={setViewerWalk}
        />
      ) : (
        <div className="flex h-[clamp(260px,46vh,560px)] items-center justify-center rounded-lg border border-border bg-surface-2/40 text-sm text-muted">
          实时画面已在放大窗口中
        </div>
      )}
      <ViewerModal
        bot={bot}
        open={popout}
        onClose={() => setPopout(false)}
        onOpenNearby={onOpenNearby}
        onWalkChange={setViewerWalk}
      />

      {/* 前往坐标（手动操控用视角里的摇杆/键盘；这里只管自动寻路到指定坐标） */}
      <Card className="p-4">
        <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
          <Navigation className="h-4 w-4 text-accent" /> 前往坐标
        </h3>
        <p className="mb-1.5 text-[11px] text-muted">填坐标自动寻路过去；手动操控请点视角右上「放大」或开「操控」。</p>
        <div className="flex gap-1.5">
          <Input value={xyz.x} onChange={(e) => setXyz((v) => ({ ...v, x: e.target.value }))} placeholder="X" disabled={disabled} />
          <Input value={xyz.y} onChange={(e) => setXyz((v) => ({ ...v, y: e.target.value }))} placeholder="Y" disabled={disabled} />
          <Input value={xyz.z} onChange={(e) => setXyz((v) => ({ ...v, z: e.target.value }))} placeholder="Z" disabled={disabled} />
          <Button size="sm" variant="primary" disabled={disabled} onClick={goto}>
            <MapPin className="h-3.5 w-3.5" /> 前往
          </Button>
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => cmd.control.stop(bot.id)} title="停止">
            <Square className="h-3.5 w-3.5" />
          </Button>
        </div>
      </Card>

      {/* 模拟按键：攻击/使用/换手/丢弃/选栏 + 移动姿态（无头 bot 发真封包，手机可点） */}
      <SimKeys
        key={`${bot.id}:${bot.connEpoch}`}
        bot={bot}
        paused={paused || popout}
        keyboardPaused={viewerWalk}
        onMovement={movement.touch}
      />

      {/* 附近 NPC 与容器快捷弹窗入口（也可随时点页面右上或 3D 视角右上小图标打开） */}
      <Card className="p-4">
        <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
          <Search className="h-4 w-4 text-accent" /> 附近交互与容器
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled}
            onClick={() => onOpenNearby?.("npc")}
          >
            <Search className="h-3.5 w-3.5" /> 扫描附近 NPC / 生物
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled}
            onClick={() => onOpenNearby?.("container")}
          >
            <Boxes className="h-3.5 w-3.5" /> 扫描附近容器
          </Button>
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-muted">
          点击直接弹出选择窗（不关闭 3D 视角），3D 画面右上角也可直接打开；服务器菜单发 <code className="rounded bg-surface-2 px-1">/menu</code> 或{" "}
          <code className="rounded bg-surface-2 px-1">/bp</code> 即可弹出。
        </p>
      </Card>
    </div>
  );
}

// 字段白名单 memo：Viewer 不该随 BOT_STATUS 每 2s 重执行；paused 用于切换标签页时挂起流/渲染。
export default memoBotTab(LiveTab, ["id", "online", "connEpoch"]);
