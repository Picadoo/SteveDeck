import { useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { RefreshCw } from "lucide-react";
import { decodeChunkPacket, decodePalette, type VoxelHit, VoxelWorldStore } from "./mesher";
import { LightWebGLRenderer, type SelectedTarget } from "./renderer";
import MeshWorker from "./meshWorker?worker";

export type ViewerPickResult =
  | { type: "entity"; id: number; kind: number; name: string; x: number; y: number; z: number; dist: number }
  | { type: "block"; x: number; y: number; z: number; nx: number; ny: number; nz: number; dist: number };

export type ViewerSelectedEntitySync =
  | { type: "removed"; id: number }
  | { type: "updated"; id: number; name: string; kind: number; x: number; y: number; z: number; dist: number };

export interface LightViewerCanvasProps {
  connUrl: string;
  token: string;
  botId: string;
  connEpoch?: number;
  firstPerson: boolean;
  viewDist: number;
  flatColor: boolean;
  showNameplates?: boolean;
  paused?: boolean;
  lockCamera?: boolean;
  resetOrbitSeq?: number;
  reloadKey: number;
  selectedTarget?: SelectedTarget;
  pickCenterReq?: { seq: number; mode: "select" | "quickUse" } | null;
  onPick?: (target: ViewerPickResult | null, mode: "select" | "quickUse") => void;
  onSelectedEntitySync?: (ev: ViewerSelectedEntitySync) => void;
  onCamYaw?: (yaw: number) => void;
  onTrafficKb?: (kb: number) => void;
}

function toUint8(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

export default function LightViewerCanvas({
  connUrl,
  token,
  botId,
  connEpoch = 0,
  firstPerson,
  viewDist,
  flatColor,
  showNameplates = true,
  paused = false,
  lockCamera = false,
  resetOrbitSeq = 0,
  reloadKey,
  selectedTarget,
  pickCenterReq,
  onPick,
  onSelectedEntitySync,
  onCamYaw,
  onTrafficKb,
}: LightViewerCanvasProps) {
  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<LightWebGLRenderer | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const fallbackStoreRef = useRef<VoxelWorldStore | null>(null);
  const viewerEndedRef = useRef(false);
  const prevConnEpochRef = useRef(connEpoch);
  const pickAtRef = useRef<((clientX: number, clientY: number, mode: "select" | "quickUse", center?: boolean) => void) | null>(
    null,
  );

  const [status, setStatus] = useState<"connecting" | "ready" | "error">("connecting");
  const [errMsg, setErrMsg] = useState("");
  const [internalReload, setInternalReload] = useState(0);
  const worldEpochRef = useRef(0);

  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const onSelectedEntitySyncRef = useRef(onSelectedEntitySync);
  onSelectedEntitySyncRef.current = onSelectedEntitySync;
  const onCamYawRef = useRef(onCamYaw);
  onCamYawRef.current = onCamYaw;
  const onTrafficRef = useRef(onTrafficKb);
  onTrafficRef.current = onTrafficKb;
  const flatColorRef = useRef(flatColor);
  flatColorRef.current = flatColor;
  const showNameplatesRef = useRef(showNameplates);
  showNameplatesRef.current = showNameplates;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const lockCameraRef = useRef(lockCamera);
  lockCameraRef.current = lockCamera;
  const firstPersonRef = useRef(firstPerson);
  firstPersonRef.current = firstPerson;
  const viewDistRef = useRef(viewDist);
  viewDistRef.current = viewDist;
  const selectedTargetRef = useRef<SelectedTarget>(selectedTarget ?? null);
  selectedTargetRef.current = selectedTarget ?? null;

  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchDistRef = useRef<number | null>(null);
  const pinchUsedRef = useRef(false);
  const tapStartRef = useRef<{ id: number; x: number; y: number; at: number; moved: boolean } | null>(null);

  // 同步选中框状态到 WebGL 渲染器
  useEffect(() => {
    rendererRef.current?.setSelectedTarget(selectedTarget ?? null);
  }, [selectedTarget]);

  // 后台切标签暂停/恢复渲染与区块流推送（保留连接与世界缓存，切回瞬开）
  useEffect(() => {
    rendererRef.current?.setPaused(paused);
    const s = socketRef.current;
    if (!s?.connected) return;
    if (paused) {
      s.emit("viewer:pause");
    } else if (typeof document === "undefined" || !document.hidden) {
      s.emit("viewer:resume");
    }
  }, [paused]);

  // 名牌显隐瞬切
  useEffect(() => {
    const r = rendererRef.current;
    if (r) r.showNameplates = showNameplates !== false;
  }, [showNameplates]);

  // 第三人称镜头复位（不断开连接）
  useEffect(() => {
    if (resetOrbitSeq > 0) {
      rendererRef.current?.resetOrbit();
    }
  }, [resetOrbitSeq]);

  // 第一人称准心点击/右键触发中心拾取
  useEffect(() => {
    if (!pickCenterReq) return;
    pickAtRef.current?.(0, 0, pickCenterReq.mode, true);
  }, [pickCenterReq]);

  // 第一/三人称纯前端瞬切（0 流量、0 重载），同时清理在途触控手势避免卡指针
  useEffect(() => {
    const r = rendererRef.current;
    if (r) r.firstPerson = firstPerson;
    pointersRef.current.clear();
    pinchDistRef.current = null;
    pinchUsedRef.current = false;
    tapStartRef.current = null;
  }, [firstPerson]);

  // 锁定视角时清理在途触控手势，避免半截拖拽卡住指针态
  useEffect(() => {
    if (lockCamera !== undefined) {
      pointersRef.current.clear();
      pinchDistRef.current = null;
      pinchUsedRef.current = false;
      tapStartRef.current = null;
    }
  }, [lockCamera]);

  // 视距增量变更（不重连、不重传已有区块）
  useEffect(() => {
    const r = rendererRef.current;
    if (r) r.viewDistance = viewDist;
    const s = socketRef.current;
    if (s?.connected) {
      s.emit("viewer:setDist", { viewDistance: viewDist });
    }
  }, [viewDist]);

  // 贴图 / 极速纯色模式瞬切
  useEffect(() => {
    const r = rendererRef.current;
    if (!r) return;
    r.setFlatColorMode(flatColor);
    const keys = r.getLoadedSectionKeys();
    if (workerRef.current) {
      workerRef.current.postMessage({ type: "flatMode", epoch: worldEpochRef.current, value: flatColor, keys });
    } else if (fallbackStoreRef.current) {
      const store = fallbackStoreRef.current;
      for (const k of keys) {
        const [cx, sy, cz] = k.split(",").map(Number);
        const m = store.buildSectionMesh(cx, sy, cz, flatColor);
        if (m) {
          r.uploadSection(
            k,
            m.opaqueVerts,
            m.opaqueIndices,
            m.transVerts,
            m.transIndices,
            m.extraOpaqueBatches,
            m.extraTransBatches,
          );
        }
      }
    }
  }, [flatColor]);

  // 核心生命周期：WebGL + Worker + Socket.IO `/viewer`
  useEffect(() => {
    const glCanvas = glCanvasRef.current;
    if (!glCanvas) return;

    setStatus("connecting");
    setErrMsg("");

    let disposed = false;
    let everReady = false;
    let authRejected = false;
    let resumeCheckTimer: ReturnType<typeof setTimeout> | null = null;

    let renderer: LightWebGLRenderer;
    try {
      renderer = new LightWebGLRenderer(glCanvas, labelCanvasRef.current, (yaw) => {
        onCamYawRef.current?.(yaw);
      });
    } catch (e) {
      setStatus("error");
      setErrMsg(e instanceof Error ? e.message : "WebGL 初始化失败");
      return;
    }

    const base = connUrl.replace(/\/+$/, "");
    renderer.firstPerson = firstPersonRef.current;
    renderer.viewDistance = viewDistRef.current;
    renderer.showNameplates = showNameplatesRef.current !== false;
    renderer.setFlatColorMode(flatColorRef.current);
    renderer.setSelectedTarget(selectedTargetRef.current);
    if (pausedRef.current) renderer.setPaused(true);
    // 图集优先相对路径，失败回退到主引擎同源路径（仅 62.5KB，强缓存后 0 流量）
    renderer.loadAtlas("./viewer/atlas-1.12.2.png", `${base}/viewer/atlas-1.12.2.png`);
    rendererRef.current = renderer;

    const onContextLost = (e: Event) => {
      e.preventDefault();
      if (!disposed) setStatus("connecting");
    };
    const onContextRestored = () => {
      if (!disposed) setInternalReload((k) => k + 1);
    };
    glCanvas.addEventListener("webglcontextlost", onContextLost);
    glCanvas.addEventListener("webglcontextrestored", onContextRestored);

    // 响应容器尺寸变化
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => renderer.resize());
      ro.observe(glCanvas);
    }
    const onWinResize = () => renderer.resize();
    window.addEventListener("resize", onWinResize);

    // Worker 失败兜底回放缓存（未收到首块确认前暂存调色板与近期压缩区块，确认 Worker 存活后立刻释放）
    let worker: Worker | null = null;
    let fallbackStore: VoxelWorldStore | null = null;
    let workerConfirmed = false;
    let lastPaletteBytes: Uint8Array | null = null;
    const recentChunks = new Map<string, Uint8Array>();
    const earlyUnloads = new Set<string>();
    let chunkSeq = 0;
    let raySeq = 1;
    const rayCallbacks = new Map<number, (hit: VoxelHit | null) => void>();

    const clearRayCallbacks = () => {
      for (const cb of rayCallbacks.values()) cb(null);
      rayCallbacks.clear();
    };

    const rebuildFallbackSection = (store: VoxelWorldStore, cx: number, sy: number, cz: number) => {
      const k = `${cx},${sy},${cz}`;
      const m = store.buildSectionMesh(cx, sy, cz, flatColorRef.current);
      if (m) {
        renderer.uploadSection(
          k,
          m.opaqueVerts,
          m.opaqueIndices,
          m.transVerts,
          m.transIndices,
          m.extraOpaqueBatches,
          m.extraTransBatches,
        );
      } else {
        renderer.removeSection(k);
      }
    };

    const rebuildFallbackNeighbors = (store: VoxelWorldStore, cx: number, sy: number, cz: number) => {
      const neighbors: Array<[number, number]> = [
        [cx - 1, cz],
        [cx + 1, cz],
        [cx, cz - 1],
        [cx, cz + 1],
      ];
      for (const [nx, nz] of neighbors) {
        if (store.getChunkSections(nx, nz)?.has(sy)) {
          rebuildFallbackSection(store, nx, sy, nz);
        }
      }
    };

    const switchToFallback = () => {
      clearRayCallbacks();
      const wasConfirmed = workerConfirmed;
      if (worker) {
        try {
          worker.terminate();
        } catch {
          /* ignore */
        }
        worker = null;
        workerRef.current = null;
      }
      if (fallbackStore) return;
      fallbackStore = new VoxelWorldStore();
      fallbackStoreRef.current = fallbackStore;
      if (lastPaletteBytes) {
        try {
          fallbackStore.setPalette(decodePalette(lastPaletteBytes));
        } catch {
          /* ignore */
        }
      }
      if (wasConfirmed) {
        // Worker 确认后已清空初期区块缓存，运行期崩溃需重新 join 拉取完整世界进入主线程 fallbackStore（P1-13）
        recentChunks.clear();
        earlyUnloads.clear();
        renderer.clearWorld();
        const s = socketRef.current;
        if (s?.connected && !disposed) {
          setStatus("connecting");
          s.emit("viewer:leave");
          s.emit(
            "viewer:join",
            { botId, viewDistance: viewDistRef.current },
            (res?: { ok: boolean; error?: string }) => {
              if (disposed) return;
              if (!res?.ok) {
                setStatus("error");
                setErrMsg(res?.error || "视角恢复失败");
              }
            },
          );
        }
        return;
      }
      for (const bytes of recentChunks.values()) {
        try {
          const decoded = decodeChunkPacket(bytes);
          if (earlyUnloads.has(`${decoded.cx},${decoded.cz}`)) continue;
          fallbackStore.setChunk(decoded);
          for (const sy of decoded.sections.keys()) {
            rebuildFallbackSection(fallbackStore, decoded.cx, sy, decoded.cz);
            rebuildFallbackNeighbors(fallbackStore, decoded.cx, sy, decoded.cz);
          }
        } catch {
          /* ignore */
        }
      }
      recentChunks.clear();
      earlyUnloads.clear();
    };

    // 尝试启动经典 IIFE 后台 meshing Worker（兼容 Chrome 64+ / Android 8+）；失败自动退回主线程并回放缓存区块
    try {
      worker = new MeshWorker();
      worker.onmessage = (ev: MessageEvent) => {
        const msg = ev.data;
        if (!msg) return;
        // P1-12：隔离旧世界世代在重连清理前投递的 Worker 滞留消息
        if (typeof msg.epoch === "number" && msg.epoch !== worldEpochRef.current) return;
        if (msg.type === "raycastResult") {
          const cb = rayCallbacks.get(msg.reqId);
          if (cb) {
            rayCallbacks.delete(msg.reqId);
            cb(msg.hit ?? null);
          }
          return;
        }
        if (!workerConfirmed && (msg.type === "mesh" || msg.type === "meshEmpty")) {
          workerConfirmed = true;
          recentChunks.clear();
          earlyUnloads.clear();
        }
        if (msg.type === "mesh") {
          renderer.uploadSection(
            msg.key,
            msg.opaqueVerts,
            msg.opaqueIndices,
            msg.transVerts,
            msg.transIndices,
            msg.extraOpaqueBatches,
            msg.extraTransBatches,
          );
        } else if (msg.type === "meshEmpty") {
          renderer.removeSection(msg.key);
        }
      };
      worker.onerror = () => {
        switchToFallback();
      };
      workerRef.current = worker;
    } catch {
      switchToFallback();
    }

    const raycastBlock = (ray: {
      ox: number;
      oy: number;
      oz: number;
      dx: number;
      dy: number;
      dz: number;
    }): Promise<VoxelHit | null> => {
      if (worker) {
        return new Promise((resolve) => {
          const reqId = raySeq++;
          const timer = setTimeout(() => {
            rayCallbacks.delete(reqId);
            resolve(null);
          }, 150);
          rayCallbacks.set(reqId, (hit) => {
            clearTimeout(timer);
            resolve(hit);
          });
          worker?.postMessage({ type: "raycast", epoch: worldEpochRef.current, reqId, ...ray, maxDist: 24 });
        });
      }
      if (fallbackStore) {
        return Promise.resolve(fallbackStore.raycast(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, 24));
      }
      return Promise.resolve(null);
    };

    pickAtRef.current = (clientX: number, clientY: number, mode: "select" | "quickUse", center = false) => {
      const r = rendererRef.current;
      if (!r || disposed) return;
      const ray = center ? r.centerRay() : r.screenToRay(clientX, clientY);
      const entHit = center ? r.pickEntityCenter(24) : r.pickEntityAt(clientX, clientY, 24);
      void raycastBlock(ray ?? { ox: 0, oy: 0, oz: 0, dx: 0, dy: 1, dz: 0 }).then((rawBlockHit) => {
        if (disposed || rendererRef.current !== r) return;
        const blockHit = ray ? rawBlockHit : null;
        if (entHit && (!blockHit || entHit.t <= blockHit.t + 0.35)) {
          onPickRef.current?.(
            {
              type: "entity",
              id: entHit.id,
              kind: entHit.kind,
              name: entHit.name,
              x: entHit.x,
              y: entHit.y,
              z: entHit.z,
              dist: entHit.dist,
            },
            mode,
          );
          return;
        }
        if (blockHit) {
          const sp = r.getSelfPos();
          const dist =
            Math.round(
              Math.hypot(blockHit.x + 0.5 - sp.x, blockHit.y + 0.5 - sp.y, blockHit.z + 0.5 - sp.z) * 10,
            ) / 10;
          onPickRef.current?.(
            {
              type: "block",
              x: blockHit.x,
              y: blockHit.y,
              z: blockHit.z,
              nx: blockHit.nx,
              ny: blockHit.ny,
              nz: blockHit.nz,
              dist,
            },
            mode,
          );
          return;
        }
        onPickRef.current?.(null, mode);
      });
    };

    // 流量统计（用于界面极简提示）
    let rxBytes = 0;
    let lastReportAt = 0;
    let lastSelSyncAt = 0;
    const addBytes = (n: number) => {
      rxBytes += n;
      const now = performance.now();
      if (now - lastReportAt >= 500) {
        lastReportAt = now;
        onTrafficRef.current?.(Math.round(rxBytes / 102.4) / 10);
      }
    };

    let skinSig = "";
    const skinUrlFor = (uname: string) =>
      `${base}/api/viewer/skin/${encodeURIComponent(botId)}/${encodeURIComponent(uname)}${
        skinSig ? `?sig=${encodeURIComponent(skinSig)}` : ""
      }`;

    const socket = io(`${base}/viewer`, {
      auth: { token },
      // polling 先行 + websocket 升级（同主通道）：反向代理 / 系统代理截走直连 WS 时仍可通过轮询连上 3D 视角
      transports: ["polling", "websocket"],
      reconnection: true,
      reconnectionDelay: 1500,
    });
    socketRef.current = socket;

    const scheduleResumeVerify = (delayMs: number, triggerReloadOnFail: boolean) => {
      if (resumeCheckTimer) clearTimeout(resumeCheckTimer);
      resumeCheckTimer = setTimeout(() => {
        resumeCheckTimer = null;
        if (disposed || authRejected) return;
        if (typeof document !== "undefined" && document.hidden) return;
        if (!socket.connected) {
          socket.connect();
          if (triggerReloadOnFail) {
            setInternalReload((k) => k + 1);
          }
        }
      }, delayMs);
    };

    const kickViewerSocket = (fromAppResume: boolean) => {
      if (disposed || authRejected || pausedRef.current) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (!socket.connected) {
        setStatus("connecting");
        // Android WebView pauseTimers() 期间 socket.active 仍可能为 true，不能跳过主动 connect()
        socket.connect();
        scheduleResumeVerify(2500, true);
      } else {
        socket.emit("viewer:resume");
        if (fromAppResume) {
          // 已连态刚恢复定时器：1.5s 后复查一次是否暴露为僵尸断线
          scheduleResumeVerify(1500, false);
        }
      }
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        if (socket.connected) socket.emit("viewer:pause");
      } else if (!pausedRef.current) {
        kickViewerSocket(false);
      }
    };
    const onAppResume = () => {
      kickViewerSocket(true);
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("stevedeck:resume", onAppResume);
    }

    socket.on("connect", () => {
      authRejected = false;
      socket.emit("viewer:join", { botId, viewDistance: viewDistRef.current }, (res?: { ok: boolean; error?: string }) => {
        if (!res?.ok) {
          setStatus("error");
          setErrMsg(res?.error || "视角启动失败");
          return;
        }
        if ((pausedRef.current || (typeof document !== "undefined" && document.hidden)) && socket.connected) {
          socket.emit("viewer:pause");
        }
      });
    });

    socket.on("disconnect", () => {
      if (everReady && !authRejected) {
        setStatus("connecting");
      }
    });

    socket.on("connect_error", (err) => {
      const raw = err?.message || "";
      if (raw === "unauthorized" || raw === "too many attempts") {
        authRejected = true;
        setStatus("error");
        setErrMsg(raw === "unauthorized" ? "访问令牌无效" : "尝试次数过多，请稍后再试");
        return;
      }
      if (everReady) {
        setStatus("connecting");
        return;
      }
      setStatus("error");
      setErrMsg(raw || "无法连接视角流");
    });

    socket.on("viewer:ended", () => {
      viewerEndedRef.current = true;
      setStatus("error");
      setErrMsg("机器人已离线");
    });

    socket.on(
      "viewer:init",
      (data: {
        palette?: unknown;
        skinSig?: string;
        self?: { username: string; hasSkin: boolean; x: number; y: number; z: number; yaw: number; pitch: number };
      }) => {
        everReady = true;
        viewerEndedRef.current = false;
        worldEpochRef.current += 1;
        const epoch = worldEpochRef.current;
        clearRayCallbacks();
        if (typeof data?.skinSig === "string") skinSig = data.skinSig;
        recentChunks.clear();
        earlyUnloads.clear();
        renderer.clearWorld();
        const palBytes = toUint8(data?.palette);
        if (palBytes) {
          lastPaletteBytes = new Uint8Array(palBytes);
          addBytes(palBytes.byteLength);
          if (worker) {
            worker.postMessage({ type: "reset", epoch });
            const copy = new Uint8Array(palBytes);
            worker.postMessage({ type: "palette", epoch, bytes: copy.buffer }, [copy.buffer]);
            if (flatColorRef.current) worker.postMessage({ type: "flatMode", epoch, value: true, keys: [] });
          } else if (fallbackStore) {
            fallbackStore.clear();
            fallbackStore.setPalette(decodePalette(palBytes));
          }
        }
        if (data?.self) {
          const s = data.self;
          renderer.updateSelf(
            s.x,
            s.y,
            s.z,
            s.yaw,
            s.pitch,
            s.username,
            s.hasSkin ? skinUrlFor(s.username) : undefined,
          );
        }
        setStatus("ready");
      },
    );

    socket.on("viewer:chunk", (raw: unknown) => {
      const bytes = toUint8(raw);
      if (!bytes) return;
      addBytes(bytes.byteLength);
      if (worker) {
        if (!workerConfirmed) {
          if (recentChunks.size >= 128) {
            const oldest = recentChunks.keys().next().value;
            if (oldest !== undefined) recentChunks.delete(oldest);
          }
          recentChunks.set(String(chunkSeq++), new Uint8Array(bytes));
        }
        const copy = new Uint8Array(bytes);
        worker.postMessage({ type: "chunk", epoch: worldEpochRef.current, bytes: copy.buffer }, [copy.buffer]);
      } else if (fallbackStore) {
        try {
          const decoded = decodeChunkPacket(bytes);
          const oldSections = fallbackStore.getChunkSections(decoded.cx, decoded.cz);
          const oldKeys = oldSections ? new Set(oldSections.keys()) : null;
          fallbackStore.setChunk(decoded);
          // P2-33：主线程降级时删除已变空的旧 section 并重建邻近边界 section
          if (oldKeys) {
            for (const oldSy of oldKeys) {
              if (!decoded.sections.has(oldSy)) {
                renderer.removeSection(`${decoded.cx},${oldSy},${decoded.cz}`);
                if (decoded.sections.has(oldSy - 16)) rebuildFallbackSection(fallbackStore, decoded.cx, oldSy - 16, decoded.cz);
                if (decoded.sections.has(oldSy + 16)) rebuildFallbackSection(fallbackStore, decoded.cx, oldSy + 16, decoded.cz);
                rebuildFallbackNeighbors(fallbackStore, decoded.cx, oldSy, decoded.cz);
              }
            }
          }
          for (const sy of decoded.sections.keys()) {
            rebuildFallbackSection(fallbackStore, decoded.cx, sy, decoded.cz);
            rebuildFallbackNeighbors(fallbackStore, decoded.cx, sy, decoded.cz);
          }
        } catch {
          /* ignore */
        }
      }
    });

    socket.on("viewer:unload", (chunks: Array<[number, number]>) => {
      if (!Array.isArray(chunks)) return;
      if (worker) {
        if (!workerConfirmed) {
          for (const [cx, cz] of chunks) {
            if (earlyUnloads.size > 256) earlyUnloads.clear();
            earlyUnloads.add(`${cx},${cz}`);
          }
        }
        worker.postMessage({ type: "unload", epoch: worldEpochRef.current, chunks });
      } else if (fallbackStore) {
        const unloaded = new Set<string>();
        const removedSecs: Array<[number, number, number]> = [];
        for (const [cx, cz] of chunks) {
          unloaded.add(`${cx},${cz}`);
          const secs = fallbackStore.getChunkSections(cx, cz);
          if (secs) {
            for (const sy of secs.keys()) {
              renderer.removeSection(`${cx},${sy},${cz}`);
              removedSecs.push([cx, sy, cz]);
            }
          }
          fallbackStore.removeChunk(cx, cz);
        }
        for (const [cx, sy, cz] of removedSecs) {
          const neighbors: Array<[number, number]> = [
            [cx - 1, cz],
            [cx + 1, cz],
            [cx, cz - 1],
            [cx, cz + 1],
          ];
          for (const [nx, nz] of neighbors) {
            if (unloaded.has(`${nx},${nz}`)) continue;
            if (fallbackStore.getChunkSections(nx, nz)?.has(sy)) {
              rebuildFallbackSection(fallbackStore, nx, sy, nz);
            }
          }
        }
      }
    });

    socket.on("viewer:blocks", (raw: unknown) => {
      const bytes = toUint8(raw);
      if (!bytes) return;
      addBytes(bytes.byteLength);
      if (worker) {
        const copy = new Uint8Array(bytes);
        worker.postMessage({ type: "blocks", epoch: worldEpochRef.current, bytes: copy.buffer }, [copy.buffer]);
      } else if (fallbackStore) {
        const arr = new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
        const touched = new Set<string>();
        const markTouched = (tcx: number, tsy: number, tcz: number) => {
          touched.add(`${tcx},${tsy},${tcz}`);
        };
        for (let i = 0; i + 3 < arr.length; i += 4) {
          const wx = arr[i];
          const wy = arr[i + 1];
          const wz = arr[i + 2];
          if (fallbackStore.setBlock(wx, wy, wz, arr[i + 3])) {
            const cx = wx >> 4;
            const sy = wy & ~15;
            const cz = wz >> 4;
            markTouched(cx, sy, cz);
            const lx = wx & 15;
            const ly = wy & 15;
            const lz = wz & 15;
            if (lx === 0) markTouched(cx - 1, sy, cz);
            else if (lx === 15) markTouched(cx + 1, sy, cz);
            if (ly === 0) markTouched(cx, sy - 16, cz);
            else if (ly === 15) markTouched(cx, sy + 16, cz);
            if (lz === 0) markTouched(cx, sy, cz - 1);
            else if (lz === 15) markTouched(cx, sy, cz + 1);
          }
        }
        for (const k of touched) {
          const [tcx, tsy, tcz] = k.split(",").map(Number);
          if (fallbackStore.getChunkSections(tcx, tcz)?.has(tsy)) {
            rebuildFallbackSection(fallbackStore, tcx, tsy, tcz);
          }
        }
      }
    });

    socket.on(
      "viewer:frame",
      (frame: {
        s?: [number, number, number, number, number];
        a?: Array<[number, number, number, number, number, number, number, number, string, number, string?]>;
        m?: Array<[number, number, number, number, number]>;
        d?: number[];
      }) => {
        if (!frame) return;
        // 粗略估算帧字节
        addBytes(
          (frame.s ? 32 : 0) +
            (frame.a ? frame.a.length * 48 : 0) +
            (frame.m ? frame.m.length * 24 : 0) +
            (frame.d ? frame.d.length * 6 : 0),
        );
        if (frame.s) {
          const [x, y, z, yaw, pitch] = frame.s;
          renderer.updateSelf(x, y, z, yaw, pitch);
        }
        const curSel = selectedTargetRef.current;
        const selEntId = curSel?.type === "entity" ? curSel.id : null;
        let syncedSel = false;
        let selMoved = false;
        if (frame.a) {
          for (const [id, kind, x, y, z, yaw, w, h, name, hasSkin, skinName] of frame.a) {
            const skinKey = skinName || name;
            renderer.upsertEntity(
              id,
              kind,
              x,
              y,
              z,
              yaw,
              w,
              h,
              name,
              hasSkin && skinKey ? skinUrlFor(skinKey) : undefined,
            );
            if (selEntId === id) {
              syncedSel = true;
              const sp = renderer.getSelfPos();
              const dist = Math.round(Math.hypot(x - sp.x, y - sp.y, z - sp.z) * 10) / 10;
              lastSelSyncAt = performance.now();
              onSelectedEntitySyncRef.current?.({ type: "updated", id, name, kind, x, y, z, dist });
            }
          }
        }
        if (frame.m) {
          for (const [id, x, y, z, yaw] of frame.m) {
            renderer.moveEntity(id, x, y, z, yaw);
            if (selEntId === id) selMoved = true;
          }
        }
        if (frame.d) {
          for (const id of frame.d) {
            renderer.removeEntity(id);
            if (selEntId === id) {
              syncedSel = true;
              onSelectedEntitySyncRef.current?.({ type: "removed", id });
            }
          }
        }
        // P2-34：选中实体位移动作或机器人自身移动时，按节点刷新选中信息条位置与距离
        if (selEntId !== null && !syncedSel && (selMoved || frame.s)) {
          const now = performance.now();
          if (selMoved || now - lastSelSyncAt >= 200) {
            const snap = renderer.getEntitySnapshot(selEntId);
            if (snap) {
              lastSelSyncAt = now;
              onSelectedEntitySyncRef.current?.({ type: "updated", ...snap });
            }
          }
        }
      },
    );

    return () => {
      disposed = true;
      pickAtRef.current = null;
      clearRayCallbacks();
      if (resumeCheckTimer) {
        clearTimeout(resumeCheckTimer);
        resumeCheckTimer = null;
      }
      glCanvas.removeEventListener("webglcontextlost", onContextLost);
      glCanvas.removeEventListener("webglcontextrestored", onContextRestored);
      window.removeEventListener("resize", onWinResize);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("stevedeck:resume", onAppResume);
      }
      ro?.disconnect();
      try {
        socket.emit("viewer:leave");
      } catch {
        /* ignore */
      }
      socket.disconnect();
      socketRef.current = null;
      worker?.terminate();
      workerRef.current = null;
      fallbackStoreRef.current = null;
      recentChunks.clear();
      earlyUnloads.clear();
      renderer.dispose();
      rendererRef.current = null;
      viewerEndedRef.current = false;
    };
  }, [connUrl, token, botId, reloadKey, internalReload]);

  // 断线快速重连恢复（P1-09）：connEpoch 变化后，若此前收到过 viewer:ended，自动重新 join 恢复 3D 流
  useEffect(() => {
    const prev = prevConnEpochRef.current;
    prevConnEpochRef.current = connEpoch;
    if (connEpoch === prev || !viewerEndedRef.current) return;
    const s = socketRef.current;
    if (!s?.connected) return;
    setStatus("connecting");
    setErrMsg("");
    s.emit("viewer:join", { botId, viewDistance: viewDistRef.current }, (res?: { ok: boolean; error?: string }) => {
      if (!res?.ok) {
        setStatus("error");
        setErrMsg(res?.error || "视角启动失败");
        return;
      }
      viewerEndedRef.current = false;
      if ((pausedRef.current || (typeof document !== "undefined" && document.hidden)) && s.connected) {
        s.emit("viewer:pause");
      }
    });
  }, [connEpoch, botId]);

  // ===== 第三人称指针交互（拖拽转视角 / 短按点选 NPC·方块 / 鼠标右键直接交互 / 双指缩放） =====
  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (firstPersonRef.current) return;
    // 鼠标右键保留给 onContextMenu 直接执行交互，不参与拖拽旋转
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (lockCameraRef.current) {
      if (!tapStartRef.current) {
        tapStartRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, at: Date.now(), moved: false };
      }
      return;
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2) {
      pinchUsedRef.current = true;
      tapStartRef.current = null;
      const pts = Array.from(pointersRef.current.values());
      pinchDistRef.current = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    } else if (pointersRef.current.size === 1) {
      tapStartRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, at: Date.now(), moved: false };
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (firstPersonRef.current) return;
    const tap = tapStartRef.current;
    if (tap && tap.id === e.pointerId && !tap.moved && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 8) {
      tap.moved = true;
    }
    if (lockCameraRef.current) return;
    const prev = pointersRef.current.get(e.pointerId);
    if (!prev) return;
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    prev.x = e.clientX;
    prev.y = e.clientY;

    if (pointersRef.current.size === 2) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (pinchDistRef.current != null && dist > 1) {
        rendererRef.current?.zoomBy((pinchDistRef.current - dist) * 3.5);
      }
      pinchDistRef.current = dist;
    } else if (pointersRef.current.size === 1) {
      rendererRef.current?.orbitBy(-dx, dy);
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const tap = tapStartRef.current;
    const wasTap =
      !firstPersonRef.current &&
      e.type === "pointerup" &&
      tap &&
      tap.id === e.pointerId &&
      !tap.moved &&
      !pinchUsedRef.current &&
      (e.pointerType !== "mouse" || e.button === 0) &&
      Date.now() - tap.at < 380 &&
      pointersRef.current.size <= 1;

    if (tap && tap.id === e.pointerId) tapStartRef.current = null;
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchDistRef.current = null;
    if (pointersRef.current.size === 0) pinchUsedRef.current = false;

    if (wasTap) {
      pickAtRef.current?.(e.clientX, e.clientY, "select");
    }
  };

  const onContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (firstPersonRef.current) return;
    pickAtRef.current?.(e.clientX, e.clientY, "quickUse");
  };

  const onWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (firstPersonRef.current || lockCameraRef.current) return;
    rendererRef.current?.zoomBy(e.deltaY);
  };

  return (
    <div className="relative h-full w-full select-none overflow-hidden bg-[#94c7f5]">
      <canvas
        ref={glCanvasRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onContextMenu={onContextMenu}
        onWheel={onWheel}
        className={
          lockCamera
            ? "block h-full w-full cursor-default touch-pan-y"
            : "block h-full w-full cursor-grab touch-none active:cursor-grabbing"
        }
      />
      <canvas ref={labelCanvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />

      {status === "connecting" && (
        <div className="pointer-events-none absolute inset-0 z-[15] flex items-center justify-center gap-2 bg-surface-2/75 text-sm text-muted backdrop-blur-sm">
          <RefreshCw className="h-4 w-4 animate-spin" />
          正在加载轻量 3D 视角…
        </div>
      )}

      {status === "error" && (
        <div className="absolute inset-0 z-[25] flex flex-col items-center justify-center gap-2.5 bg-black/70 px-4 text-center text-sm text-white">
          <span>{errMsg || "视角连接中断"}</span>
          <button
            type="button"
            onClick={() => setInternalReload((k) => k + 1)}
            className="flex items-center gap-1.5 rounded-md border border-white/25 bg-white/15 px-3 py-1 text-xs text-white transition-colors hover:bg-white/25"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            重新连接
          </button>
        </div>
      )}
    </div>
  );
}
