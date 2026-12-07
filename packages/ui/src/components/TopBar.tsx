import { useState } from "react";
import { Wifi, WifiOff, Loader2, Moon, Sun, PanelLeft, PanelLeftClose, Settings } from "lucide-react";
import { useStore } from "@/store/useStore";
import { IconButton, Badge, StatusDot } from "@/components/ui/primitives";
import SettingsDialog from "./SettingsDialog";
import WindowControls from "./WindowControls";
import UpdateBadge from "./UpdateBadge";

export default function TopBar({
  navOpen,
  onToggleNav,
}: {
  navOpen: boolean;
  onToggleNav: () => void;
}) {
  const connStatus = useStore((s) => s.conn.status);
  const localEmbedded = useStore((s) => !!s.conn.localEmbedded);
  const theme = useStore((s) => s.theme);
  const toggleTheme = useStore((s) => s.toggleTheme);
  // 订阅原始字段，避免每 2s 的 BOT_STATUS 导致 TopBar 与其子树反复重渲
  const selectedUsername = useStore((s) => s.bots.find((b) => b.id === s.selectedId)?.username ?? null);
  const selectedHost = useStore((s) => s.bots.find((b) => b.id === s.selectedId)?.host ?? null);
  const selectedOnline = useStore((s) => s.bots.find((b) => b.id === s.selectedId)?.online ?? false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  return (
    <>
      <header
        data-tauri-drag-region
        className="flex h-12 shrink-0 items-center justify-between border-b border-border bg-surface px-4 drag-region"
      >
        <div className="no-drag flex min-w-0 items-center gap-2">
          <IconButton onClick={onToggleNav} title={navOpen ? "收起侧栏" : "展开侧栏"}>
            {navOpen ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeft className="h-4 w-4" />}
          </IconButton>
          {selectedUsername ? (
            <>
              <StatusDot online={selectedOnline} />
              <span className="truncate text-sm font-medium">{selectedUsername}</span>
              <span className="truncate text-xs text-muted">@{selectedHost}</span>
            </>
          ) : (
            <span className="text-sm text-muted">未选择机器人</span>
          )}
        </div>
        <div className="no-drag flex items-center gap-2">
          <UpdateBadge />
          {localEmbedded ? (
            connStatus === "connecting" ? (
              <Badge tone="warning">
                <Loader2 className="h-3 w-3 animate-spin" /> 启动中
              </Badge>
            ) : connStatus === "online" ? null : (
              <Badge tone="danger">
                <WifiOff className="h-3 w-3" /> 引擎异常
              </Badge>
            )
          ) : connStatus === "connecting" ? (
            <Badge tone="warning">
              <Loader2 className="h-3 w-3 animate-spin" /> 连接中
            </Badge>
          ) : connStatus === "online" ? (
            <Badge tone="success">
              <Wifi className="h-3 w-3" /> 已连接
            </Badge>
          ) : (
            <Badge tone="danger">
              <WifiOff className="h-3 w-3" /> 离线
            </Badge>
          )}
          <IconButton onClick={toggleTheme} title="切换主题">
            {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </IconButton>
          <IconButton onClick={() => setSettingsOpen(true)} title="设置">
            <Settings className="h-4 w-4" />
          </IconButton>
          <WindowControls className="-mr-4 self-stretch" />
        </div>
      </header>

      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </>
  );
}
