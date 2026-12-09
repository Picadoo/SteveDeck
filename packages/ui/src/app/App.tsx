import { useEffect, useState } from "react";
import { PROTOCOL_VERSION } from "@mcbot/protocol";
import { useStore } from "@/store/useStore";
import { connect, loadSaved, parseConnectionString, tryTauriAutoConnect } from "@/lib/engine";
import { cn } from "@/lib/cn";
import ConnectScreen from "@/features/connect/ConnectScreen";
import Sidebar from "@/components/Sidebar";
import TopBar from "@/components/TopBar";
import BotPanel from "@/features/bot/BotPanel";
import TitleBar from "@/components/TitleBar";
import Toaster from "@/components/ui/Toaster";
import ErrorBoundary from "@/components/ErrorBoundary";
import { startUpdateWatcher } from "@/lib/updater";

const NAV_KEY = "mcbot.nav";
const LOCAL_EMBED_KEY = "mcbot.localEmbedded";
const isDesktop = () => typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches;

export default function App() {
  const status = useStore((s) => s.conn.status);
  const engine = useStore((s) => s.conn.engine);
  const theme = useStore((s) => s.theme);
  // 侧栏开合：桌面端默认展开且记忆上次选择；移动端为抽屉，默认收起
  const [navOpen, setNavOpen] = useState(() => {
    try {
      const saved = localStorage.getItem(NAV_KEY);
      if (saved != null) return saved === "1";
    } catch {
      /* ignore */
    }
    return isDesktop();
  });

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  // 桌面版静默自动更新：启动后台检查/下载，就绪后只在顶栏角落亮指示器（不弹窗、不打断挂机）
  useEffect(() => {
    startUpdateWatcher();
  }, []);

  useEffect(() => {
    // 扫码直连：URL #mcbot=<连接串>（引擎二维码即此格式）→ 浏览器打开即自动配对。
    // 连接串读完立即从地址栏清掉，不把令牌留在地址栏/分享截图里。
    try {
      const m = /[#&]mcbot=([^&]+)/.exec(window.location.hash);
      if (m) {
        const parsed = parseConnectionString(decodeURIComponent(m[1]));
        if (parsed) {
          const isLocalFlag = /(?:^|[#&])local=1(?:&|$)/.test(window.location.hash);
          try {
            if (isLocalFlag) sessionStorage.setItem(LOCAL_EMBED_KEY, "1");
            else sessionStorage.removeItem(LOCAL_EMBED_KEY);
          } catch {
            /* ignore */
          }
          history.replaceState(null, "", window.location.pathname + window.location.search);
          connect(parsed.url, parsed.token || "", { localEmbedded: isLocalFlag });
          return;
        }
      }
    } catch {
      /* 解析失败走常规流程 */
    }
    // 内置桌面版（Tauri 内）：先向 Rust 取本地引擎地址+令牌自动连接；
    // 非 Tauri（网页/移动浏览器）或取不到时，回退到上次保存的连接。
    let cancelled = false;
    void (async () => {
      const viaTauri = await tryTauriAutoConnect();
      if (cancelled || viaTauri) return;
      const saved = loadSaved();
      if (saved) {
        const isLocalHost = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(saved.url);
        let wasLocalEmbedded = false;
        try {
          wasLocalEmbedded = sessionStorage.getItem(LOCAL_EMBED_KEY) === "1";
        } catch {
          /* ignore */
        }
        connect(saved.url, saved.token, { localEmbedded: isLocalHost && wasLocalEmbedded });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切换侧栏（记忆桌面端偏好）
  function toggleNav() {
    setNavOpen((v) => {
      const nv = !v;
      try {
        localStorage.setItem(NAV_KEY, nv ? "1" : "0");
      } catch {
        /* ignore */
      }
      return nv;
    });
  }

  const showMain = status === "online" || status === "connecting";

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      {/* 桌面无边框：连接屏显示细标题栏；主界面的窗口控制并入 TopBar */}
      {!showMain && <TitleBar />}

      {!showMain ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <ConnectScreen />
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {/* 侧栏：可收起。桌面端收起后回收空间；移动端为抽屉浮层 */}
          <div
            className={cn(
              "fixed inset-y-0 left-0 z-40 transition-transform duration-200 md:static md:z-auto",
              navOpen ? "translate-x-0" : "-translate-x-full md:hidden",
            )}
          >
            <Sidebar
              visible={navOpen}
              onNavigate={() => {
                if (!isDesktop()) setNavOpen(false); // 仅移动端选号后自动收抽屉
              }}
            />
          </div>
          {navOpen && (
            <div className="fixed inset-0 z-30 bg-black/40 md:hidden" onClick={() => setNavOpen(false)} aria-hidden />
          )}

          <div className="flex min-w-0 flex-1 flex-col">
            <TopBar navOpen={navOpen} onToggleNav={toggleNav} />
            {status === "connecting" && (
              <div className="shrink-0 bg-warning/15 px-4 py-1.5 text-center text-xs text-warning">
                正在连接引擎…
              </div>
            )}
            {/* 版本错位提示：新客户端连旧引擎时新功能会静默没反应（未知动作只打日志），必须让用户知道为什么 */}
            {status === "online" && engine && engine.protocolVersion !== PROTOCOL_VERSION && (
              <div className="shrink-0 bg-warning/15 px-4 py-1.5 text-center text-xs text-warning">
                {engine.protocolVersion < PROTOCOL_VERSION
                  ? `引擎版本较旧（协议 v${engine.protocolVersion}，客户端 v${PROTOCOL_VERSION}）——新增的脚本动作/触发器在该引擎上无效，请更新引擎`
                  : `客户端版本较旧（协议 v${PROTOCOL_VERSION}，引擎 v${engine.protocolVersion}）——建议更新客户端`}
              </div>
            )}
            <main className="min-h-0 flex-1 overflow-hidden">
              {/* 面板级边界：GuiWindow/聊天栏等渲染服务器任意数据，崩了不连累侧栏和顶栏 */}
              <ErrorBoundary label="机器人面板">
                <BotPanel />
              </ErrorBoundary>
            </main>
          </div>
        </div>
      )}

      <Toaster />
    </div>
  );
}
