import http from "http";
import https from "https";
import type { Express, Request, Response } from "express";
import type { Server as IOServer, Socket } from "socket.io";
import type { HandshakeAuth } from "@mcbot/protocol";
import { botManager } from "../botManager";
import { getVersionVisualMap, type VersionVisualMap } from "./blockVisuals";
import { packChunkColumn, resolveBlockUpdateVisualId } from "./chunkPacker";
import { createEntitySyncState, round2, round3, syncViewerEntities, type EntitySyncState } from "./entitySync";

/**
 * 极简自研 3D 视角服务端（单端口、零 prismarine-viewer、二进制压缩流）：
 *  - 复用引擎主端口的 Socket.IO `/viewer` 命名空间，共享令牌鉴权与限流，不再需要 8800-8803 端口池；
 *  - 区块采用「局部调色板位打包 + deflateRaw」二进制流式推送（由近及远螺旋加载），较原版省流量 95%+；
 *  - 实体与位置 10 Hz 合帧节流 + 视距裁剪 + 静止去噪，屏蔽无用盔甲架/经验球，并在全息名牌延迟到达时自动补发；
 *  - 玩家真实皮肤经主引擎 `/api/viewer/skin/:botId/:username` 缓存代理（防浏览器 CORS）。
 */

const MIN_VIEW_DIST = 2;
const MAX_VIEW_DIST = 7;
const DEFAULT_VIEW_DIST = Math.max(
  MIN_VIEW_DIST,
  Math.min(MAX_VIEW_DIST, Number(process.env.ENGINE_VIEWER_DISTANCE) || 3),
);
const CHUNK_BATCH_SIZE = 4;
const CHUNK_BATCH_DELAY_MS = 12;
const FRAME_INTERVAL_MS = 100; // 10 Hz
const BLOCK_FLUSH_MS = 50;

function clampDist(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_VIEW_DIST;
  return Math.max(MIN_VIEW_DIST, Math.min(MAX_VIEW_DIST, Math.round(n)));
}

function spiralOffsets(radius: number): Array<[number, number]> {
  const out: Array<[number, number]> = [[0, 0]];
  for (let r = 1; r <= radius; r++) {
    for (let dx = -r; dx <= r; dx++) out.push([dx, -r]);
    for (let dz = -r + 1; dz <= r; dz++) out.push([r, dz]);
    for (let dx = r - 1; dx >= -r; dx--) out.push([dx, r]);
    for (let dz = r - 1; dz >= -r + 1; dz--) out.push([-r, dz]);
  }
  return out;
}

function getSkinUrl(bot: any, username: string | undefined): string | null {
  if (!username || !bot?.players) return null;
  const url = bot.players[username]?.skinData?.url;
  return typeof url === "string" && /^https?:\/\//.test(url) ? url : null;
}

interface ViewerSession {
  socket: Socket;
  botId: string;
  inst: any;
  bot: any;
  visualMap: VersionVisualMap;
  viewDistance: number;
  centerCx: number;
  centerCz: number;
  sentChunks: Set<string>;
  chunkQueue: Array<[number, number]>;
  queuedSet: Set<string>;
  queueTimer: ReturnType<typeof setTimeout> | null;
  frameTimer: ReturnType<typeof setInterval> | null;
  blockFlushTimer: ReturnType<typeof setTimeout> | null;
  pendingBlocks: Map<string, [number, number, number, number]>; // key -> [x, y, z, visualId]
  lastSelf: [number, number, number, number, number] | null;
  entitySync: EntitySyncState;
  paused: boolean;
  pausedDirtyChunks: Set<string>;
  frameTick: number;
  cleanup: () => void;
}

// 每个 bot 当前活跃的视角会话数（驱动 _viewerActive，通知 packetFilter 放行实体/光照包）
const activeCountByBot = new Map<string, number>();

function incActive(botId: string, inst: { _viewerActive?: boolean; _viewerDistance?: number; restoreChunkRetention?: (r?: number) => void }): void {
  const next = (activeCountByBot.get(botId) || 0) + 1;
  activeCountByBot.set(botId, next);
  inst._viewerActive = true;
  inst.restoreChunkRetention?.(inst._viewerDistance);
}

function decActive(botId: string, inst: { _viewerActive?: boolean }): void {
  const next = Math.max(0, (activeCountByBot.get(botId) || 1) - 1);
  if (next === 0) {
    activeCountByBot.delete(botId);
    inst._viewerActive = false;
  } else {
    activeCountByBot.set(botId, next);
  }
}

export interface ViewerAuthDeps {
  safeEqualToken: (a: string, b: string) => boolean;
  token: string;
  handshakeRateExceeded: (ip: string) => boolean;
  noteHandshakeFail: (ip: string) => void;
}

export function registerViewerServer(app: Express, io: IOServer, authDeps: ViewerAuthDeps): void {
  // ===== 玩家皮肤缓存代理（无 CORS 烦恼，10 分钟内存缓存；Citizens 移除 player_info 后按 botId:username 兜底保留皮肤 URL） =====
  const skinCache = new Map<string, { buf: Buffer; at: number }>();
  const skinUrlMemo = new Map<string, string>();
  const resolveSkinUrl = (botId: string, bot: any, username: string | undefined): string | null => {
    if (!username) return null;
    const key = `${botId}:${username}`;
    const live = getSkinUrl(bot, username);
    if (live) {
      if (skinUrlMemo.has(key)) skinUrlMemo.delete(key);
      else if (skinUrlMemo.size >= 512) {
        const oldest = skinUrlMemo.keys().next().value;
        if (oldest !== undefined) skinUrlMemo.delete(oldest);
      }
      skinUrlMemo.set(key, live);
      return live;
    }
    return skinUrlMemo.get(key) || null;
  };

  app.get("/api/viewer/skin/:botId/:username", (req: Request, res: Response): void => {
    const botId = String(req.params.botId || "");
    const username = String(req.params.username || "");
    const inst = botManager.getInstance(botId);
    const url = resolveSkinUrl(botId, inst?.bot, username);
    if (!url) {
      res.status(404).end();
      return;
    }
    const cacheKey = `${username}:${url}`;
    const hit = skinCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) {
      res.set("Content-Type", "image/png");
      res.set("Cache-Control", "public, max-age=600");
      res.end(hit.buf);
      return;
    }
    const lib = url.startsWith("https") ? https : http;
    const up = lib.get(url, { timeout: 8000 }, (r) => {
      if (r.statusCode !== 200) {
        r.resume();
        if (!res.headersSent) res.status(502).end();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      r.on("data", (c: Buffer) => {
        total += c.length;
        if (total <= 512 * 1024) chunks.push(c);
      });
      r.on("end", () => {
        if (total > 512 * 1024) {
          if (!res.headersSent) res.status(502).end();
          return;
        }
        const buf = Buffer.concat(chunks);
        if (skinCache.size > 256) skinCache.clear();
        skinCache.set(cacheKey, { buf, at: Date.now() });
        if (!res.headersSent) {
          res.set("Content-Type", "image/png");
          res.set("Cache-Control", "public, max-age=600");
          res.end(buf);
        }
      });
    });
    up.on("timeout", () => {
      up.destroy();
      if (!res.headersSent) res.status(504).end();
    });
    up.on("error", () => {
      if (!res.headersSent) res.status(502).end();
    });
  });

  // ===== Socket.IO `/viewer` 命名空间 =====
  const nsp = io.of("/viewer");

  nsp.use((socket, next) => {
    const ip = socket.handshake.address || "unknown";
    if (authDeps.handshakeRateExceeded(ip)) {
      next(new Error("too many attempts"));
      return;
    }
    const auth = socket.handshake.auth as HandshakeAuth;
    if (!auth || typeof auth.token !== "string" || !authDeps.safeEqualToken(auth.token, authDeps.token)) {
      authDeps.noteHandshakeFail(ip);
      next(new Error("unauthorized"));
      return;
    }
    next();
  });

  nsp.on("connection", (socket) => {
    let session: ViewerSession | null = null;

    const detachSession = () => {
      if (!session) return;
      const s = session;
      session = null;
      s.cleanup();
    };

    const enqueueChunk = (s: ViewerSession, cx: number, cz: number) => {
      if (s.paused) return;
      const key = `${cx},${cz}`;
      if (s.sentChunks.has(key) || s.queuedSet.has(key)) return;
      s.queuedSet.add(key);
      s.chunkQueue.push([cx, cz]);
      pumpChunks(s);
    };

    const pumpChunks = (s: ViewerSession) => {
      if (s.paused || s.queueTimer || s.chunkQueue.length === 0) return;
      const runBatch = () => {
        s.queueTimer = null;
        if (session !== s || s.paused || !socket.connected || !s.bot?.world) return;
        let sent = 0;
        while (sent < CHUNK_BATCH_SIZE && s.chunkQueue.length > 0) {
          const [cx, cz] = s.chunkQueue.shift()!;
          const key = `${cx},${cz}`;
          s.queuedSet.delete(key);
          if (Math.abs(cx - s.centerCx) > s.viewDistance || Math.abs(cz - s.centerCz) > s.viewDistance) {
            continue;
          }
          const col = s.bot.world.getColumn?.(cx, cz);
          if (!col) continue;
          try {
            const packed = packChunkColumn(cx, cz, col, s.visualMap);
            s.sentChunks.add(key);
            socket.emit("viewer:chunk", packed);
            sent++;
          } catch {
            /* 单个坏区块不中断整条流 */
          }
        }
        if (!s.paused && s.chunkQueue.length > 0 && session === s && socket.connected) {
          s.queueTimer = setTimeout(runBatch, CHUNK_BATCH_DELAY_MS);
        }
      };
      s.queueTimer = setTimeout(runBatch, 0);
    };

    const syncVisibleChunks = (s: ViewerSession, forceCenter?: [number, number]) => {
      const pos = s.bot?.entity?.position;
      const cx = forceCenter ? forceCenter[0] : pos ? Math.floor(pos.x / 16) : s.centerCx;
      const cz = forceCenter ? forceCenter[1] : pos ? Math.floor(pos.z / 16) : s.centerCz;
      s.centerCx = cx;
      s.centerCz = cz;

      // 1. 卸载超出视距 + 1 格迟滞区的已发区块（避免跨区块边界来回晃动反复重传）
      const unloadRadius = s.viewDistance + 1;
      const toUnload: Array<[number, number]> = [];
      for (const key of s.sentChunks) {
        const [kx, kz] = key.split(",").map(Number);
        if (Math.abs(kx - cx) > unloadRadius || Math.abs(kz - cz) > unloadRadius) {
          s.sentChunks.delete(key);
          toUnload.push([kx, kz]);
        }
      }
      if (toUnload.length > 0) {
        socket.emit("viewer:unload", toUnload);
      }

      if (s.paused) return;

      // 2. 按螺旋由近及远入队缺失区块
      for (const [dx, dz] of spiralOffsets(s.viewDistance)) {
        enqueueChunk(s, cx + dx, cz + dz);
      }
    };

    const flushPendingBlocks = (s: ViewerSession) => {
      s.blockFlushTimer = null;
      if (session !== s || s.paused || !socket.connected || s.pendingBlocks.size === 0) return;
      const entries = Array.from(s.pendingBlocks.values());
      s.pendingBlocks.clear();
      const buf = Buffer.allocUnsafe(entries.length * 16);
      for (let i = 0; i < entries.length; i++) {
        const [bx, by, bz, vid] = entries[i];
        const base = i * 16;
        buf.writeInt32LE(bx, base);
        buf.writeInt32LE(by, base + 4);
        buf.writeInt32LE(bz, base + 8);
        buf.writeInt32LE(vid, base + 12);
      }
      socket.emit("viewer:blocks", buf);
    };

    const pushFrame = (s: ViewerSession) => {
      if (session !== s || s.paused || !socket.connected || !s.bot?.entity) return;
      const e = s.bot.entity;
      const p = e.position;
      if (!p) return;
      s.frameTick++;

      // 检测是否跨区块
      const ncx = Math.floor(p.x / 16);
      const ncz = Math.floor(p.z / 16);
      if (ncx !== s.centerCx || ncz !== s.centerCz) {
        syncVisibleChunks(s, [ncx, ncz]);
      }

      // 自身位姿（有变化才发）
      const selfTuple: [number, number, number, number, number] = [
        round2(p.x),
        round2(p.y),
        round2(p.z),
        round3(e.yaw || 0),
        round3(e.pitch || 0),
      ];
      let selfChanged = false;
      if (!s.lastSelf) {
        selfChanged = true;
      } else {
        for (let i = 0; i < 5; i++) {
          if (Math.abs(selfTuple[i] - s.lastSelf[i]) >= (i < 3 ? 0.02 : 0.02)) {
            selfChanged = true;
            break;
          }
        }
      }
      if (selfChanged) s.lastSelf = selfTuple;

      // 视距内实体（以方圆 viewDistance*16 + 12 格为界，极省带宽）
      const maxDistSq = (s.viewDistance * 16 + 12) ** 2;
      const rawEntities = Object.values(s.bot.entities || {}) as any[];
      const { added, moved, removed } = syncViewerEntities(
        s.entitySync,
        rawEntities,
        e,
        maxDistSq,
        (uname) => !!resolveSkinUrl(s.botId, s.bot, uname),
        s.frameTick,
      );

      if (selfChanged || added.length > 0 || moved.length > 0 || removed.length > 0) {
        const frame: Record<string, unknown> = {};
        if (selfChanged) frame.s = selfTuple;
        if (added.length > 0) frame.a = added;
        if (moved.length > 0) frame.m = moved;
        if (removed.length > 0) frame.d = removed;
        socket.emit("viewer:frame", frame);
      }
    };

    socket.on(
      "viewer:join",
      (
        payload: { botId?: string; viewDistance?: number } | undefined,
        ack?: (res: { ok: boolean; error?: string }) => void,
      ) => {
        detachSession();
        const botId = String(payload?.botId || "");
        const inst = botManager.getInstance(botId);
        const bot = inst?.bot;
        if (!inst || !bot?.entity?.position || !bot.world) {
          ack?.({ ok: false, error: "机器人离线或尚未进入世界" });
          return;
        }

        const version = String(bot.version || inst.config?.version || "1.12.2");
        const visualMap = getVersionVisualMap(version);
        const viewDistance = clampDist(payload?.viewDistance);
        const pos = bot.entity.position;
        const cx = Math.floor(pos.x / 16);
        const cz = Math.floor(pos.z / 16);

        // 探测该世界的 minY / worldHeight
        const curCol = bot.world.getColumn?.(cx, cz);
        const minY = typeof curCol?.minY === "number" ? curCol.minY : typeof bot.game?.minY === "number" ? bot.game.minY : 0;
        const worldHeight =
          typeof curCol?.worldHeight === "number"
            ? curCol.worldHeight
            : typeof bot.game?.height === "number"
              ? bot.game.height
              : 256;

        const onChunkLoad = (chunkPos: any) => {
          if (!session || session.bot !== bot || !chunkPos) return;
          const lcx = Math.floor(chunkPos.x / 16);
          const lcz = Math.floor(chunkPos.z / 16);
          if (Math.abs(lcx - session.centerCx) <= session.viewDistance && Math.abs(lcz - session.centerCz) <= session.viewDistance) {
            // 新加载或重刷区块：移除旧已发标记并重新排队（暂停期间留给 resume 时统一同步）
            session.sentChunks.delete(`${lcx},${lcz}`);
            if (!session.paused) enqueueChunk(session, lcx, lcz);
          }
        };

        const onBlockUpdate = (oldBlock: any, newBlock: any) => {
          if (!session || session.bot !== bot) return;
          const bp = newBlock?.position || oldBlock?.position;
          if (!bp) return;
          const bcx = Math.floor(bp.x / 16);
          const bcz = Math.floor(bp.z / 16);
          const chunkKey = `${bcx},${bcz}`;
          if (!session.sentChunks.has(chunkKey)) return;
          const vid = resolveBlockUpdateVisualId(newBlock, visualMap);
          // 跳过视觉效果完全相同的纯状态跳变（水流等级/红石信号/作物生长）
          if (oldBlock && resolveBlockUpdateVisualId(oldBlock, visualMap) === vid) return;
          if (session.paused) {
            if (session.pausedDirtyChunks.size < 64) session.pausedDirtyChunks.add(chunkKey);
            return;
          }
          const bx = bp.x | 0;
          const by = bp.y | 0;
          const bz = bp.z | 0;
          session.pendingBlocks.set(`${bx},${by},${bz}`, [bx, by, bz, vid]);
          if (!session.blockFlushTimer) {
            session.blockFlushTimer = setTimeout(() => {
              if (session) flushPendingBlocks(session);
            }, BLOCK_FLUSH_MS);
          }
        };

        const onEnd = () => {
          if (session?.bot === bot) {
            socket.emit("viewer:ended", { reason: "bot offline" });
            detachSession();
          }
        };

        const s: ViewerSession = {
          socket,
          botId,
          inst,
          bot,
          visualMap,
          viewDistance,
          centerCx: cx,
          centerCz: cz,
          sentChunks: new Set(),
          chunkQueue: [],
          queuedSet: new Set(),
          queueTimer: null,
          frameTimer: null,
          blockFlushTimer: null,
          pendingBlocks: new Map(),
          lastSelf: null,
          entitySync: createEntitySyncState(),
          paused: false,
          pausedDirtyChunks: new Set(),
          frameTick: 0,
          cleanup: () => {
            if (s.queueTimer) clearTimeout(s.queueTimer);
            if (s.frameTimer) clearInterval(s.frameTimer);
            if (s.blockFlushTimer) clearTimeout(s.blockFlushTimer);
            try {
              bot.removeListener("chunkColumnLoad", onChunkLoad);
              bot.removeListener("blockUpdate", onBlockUpdate);
              bot.removeListener("end", onEnd);
            } catch {
              /* ignore */
            }
            decActive(botId, inst);
          },
        };

        session = s;
        inst._viewerDistance = viewDistance;
        incActive(botId, inst);
        inst.restoreChunkRetention?.(viewDistance);

        bot.on("chunkColumnLoad", onChunkLoad);
        bot.on("blockUpdate", onBlockUpdate);
        bot.once("end", onEnd);

        const uname = String(bot.username || "");
        socket.emit("viewer:init", {
          botId,
          version,
          minY,
          worldHeight,
          palette: Buffer.from(visualMap.paletteBytes),
          self: {
            username: uname,
            hasSkin: !!resolveSkinUrl(botId, bot, uname),
            x: round2(pos.x),
            y: round2(pos.y),
            z: round2(pos.z),
            yaw: round3(bot.entity.yaw || 0),
            pitch: round3(bot.entity.pitch || 0),
          },
        });

        ack?.({ ok: true });

        // 立刻推送首帧实体 + 螺旋区块流
        pushFrame(s);
        syncVisibleChunks(s, [cx, cz]);
        s.frameTimer = setInterval(() => pushFrame(s), FRAME_INTERVAL_MS);
      },
    );

    socket.on("viewer:setDist", (payload: { viewDistance?: number } | undefined) => {
      if (!session) return;
      const next = clampDist(payload?.viewDistance);
      if (next === session.viewDistance) return;
      session.viewDistance = next;
      if (session.inst) {
        session.inst._viewerDistance = next;
        session.inst.restoreChunkRetention?.(next);
      }
      syncVisibleChunks(session);
    });

    socket.on("viewer:pause", () => {
      if (!session) return;
      session.paused = true;
      if (session.queueTimer) {
        clearTimeout(session.queueTimer);
        session.queueTimer = null;
      }
      if (session.blockFlushTimer) {
        clearTimeout(session.blockFlushTimer);
        session.blockFlushTimer = null;
      }
      session.pendingBlocks.clear();
    });

    socket.on("viewer:resume", () => {
      if (!session?.paused) return;
      session.paused = false;
      for (const ck of session.pausedDirtyChunks) {
        session.sentChunks.delete(ck);
      }
      session.pausedDirtyChunks.clear();
      pushFrame(session);
      syncVisibleChunks(session);
    });

    socket.on("viewer:leave", () => {
      detachSession();
    });

    socket.on("disconnect", () => {
      detachSession();
    });
  });
}
