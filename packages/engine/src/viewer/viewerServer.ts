import http from "http";
import https from "https";
import type { Express, Request, Response } from "express";
import type { Server as IOServer } from "socket.io";
import type { HandshakeAuth } from "@mcbot/protocol";
import { botManager } from "../botManager";
import { entityList } from "../utils/entityList";
import { getVersionVisualMap } from "./blockVisuals";
import { canSendViewerData, ViewerChunks } from "./viewerChunks";
import { createEntitySyncState, round2, round3, syncViewerEntities, type EntitySyncState } from "./entitySync";
import {
  hasPngHeader,
  isAllowedSkinUrl,
  lookupSafeSkinAddress,
  signSkinToken,
  verifySkinToken,
} from "./skinSafety";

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
  Math.min(MAX_VIEW_DIST, Math.round(Number(process.env.ENGINE_VIEWER_DISTANCE) || 3)),
);
const FRAME_INTERVAL_MS = 100; // 10 Hz

function clampDist(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_VIEW_DIST;
  return Math.max(MIN_VIEW_DIST, Math.min(MAX_VIEW_DIST, Math.round(n)));
}

function worldReady(bot: any): boolean {
  const pos = bot?.entity?.position;
  return !!bot?.world && Number.isFinite(pos?.x) && Number.isFinite(pos?.y) && Number.isFinite(pos?.z);
}

interface ViewerSession {
  botId: string;
  inst: any;
  bot: any;
  viewDistance: number;
  chunks: ViewerChunks | null;
  frameTimer: ReturnType<typeof setInterval> | null;
  lastSelf: [number, number, number, number, number] | null;
  entitySync: EntitySyncState;
  paused: boolean;
  frameTick: number;
  cleanup: () => void;
}

// 每个 bot 当前活跃的 3D 视角会话集合（用于驱动 _viewerActive 及按全部看客最大视距同步服务端视距，P2-35）
const activeSessionsByBot = new Map<string, Set<ViewerSession>>();

function syncBotViewerState(
  botId: string,
  inst: {
    _viewerActive?: boolean;
    _viewerDistance?: number;
    restoreChunkRetention?: (r?: number) => void;
    syncClientViewDistance?: () => void;
  },
): void {
  const set = activeSessionsByBot.get(botId);
  let maxDist = 0;
  if (set) {
    for (const s of set) {
      if (!s.paused && s.viewDistance > maxDist) maxDist = s.viewDistance;
    }
  }
  inst._viewerActive = maxDist > 0;
  inst._viewerDistance = maxDist;
  if (maxDist > 0) {
    inst.restoreChunkRetention?.(maxDist);
  } else {
    inst.syncClientViewDistance?.();
  }
}

function addViewerSession(s: ViewerSession): void {
  let set = activeSessionsByBot.get(s.botId);
  if (!set) {
    set = new Set();
    activeSessionsByBot.set(s.botId, set);
  }
  set.add(s);
  syncBotViewerState(s.botId, s.inst);
}

function removeViewerSession(s: ViewerSession): void {
  const set = activeSessionsByBot.get(s.botId);
  if (set) {
    set.delete(s);
    if (set.size === 0) activeSessionsByBot.delete(s.botId);
  }
  syncBotViewerState(s.botId, s.inst);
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
    const cached = skinUrlMemo.get(key);
    let live: unknown;
    try { live = bot?.players?.[username]?.skinData?.url; } catch { return cached ?? null; }
    if (typeof live === "string" && (live === cached || isAllowedSkinUrl(live))) {
      if (cached !== undefined) skinUrlMemo.delete(key);
      else if (skinUrlMemo.size >= 512) {
        const oldest = skinUrlMemo.keys().next().value;
        if (oldest !== undefined) skinUrlMemo.delete(oldest);
      }
      skinUrlMemo.set(key, live);
      return live;
    }
    return cached ?? null;
  };

  app.get("/api/viewer/skin/:botId/:username", async (req: Request, res: Response): Promise<void> => {
    const botId = String(req.params.botId || "");
    const username = String(req.params.username || "");
    const authHeader = String(req.headers.authorization || "");
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    const sig = String(req.query.sig || "");
    const authedByBearer = bearer ? authDeps.safeEqualToken(bearer, authDeps.token) : false;
    const authedBySig = sig ? verifySkinToken(botId, sig, authDeps.token, authDeps.safeEqualToken) : false;
    if (!authedByBearer && !authedBySig) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    const inst = botManager.getInstance(botId);
    const url = resolveSkinUrl(botId, inst?.bot, username);
    const parsedUrl = url ? isAllowedSkinUrl(url) : null;
    if (!url || !parsedUrl) {
      res.status(404).end();
      return;
    }
    const cacheKey = `${username}:${url}`;
    const hit = skinCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) {
      res.set("Content-Type", "image/png");
      res.set("Cache-Control", "private, max-age=600");
      res.end(hit.buf);
      return;
    }

    // DNS 解析与私网地址检查，防止 DNS 重绑定或游戏服投毒内网 HTTP SSRF
    const resolved = await lookupSafeSkinAddress(parsedUrl.hostname);
    if (!resolved || res.destroyed || res.writableEnded) {
      if (!res.headersSent && !res.writableEnded) res.status(403).end();
      return;
    }

    const lib = parsedUrl.protocol === "https:" ? https : http;
    let settled = false;
    const up = lib.get(
      parsedUrl.href,
      {
        timeout: 8000,
        lookup: (_host, _opts, cb) => cb(null, resolved.address, resolved.family),
      } as https.RequestOptions,
      (r) => {
        if (r.statusCode !== 200) {
          r.resume();
          if (!settled && !res.headersSent && !res.writableEnded) res.status(502).end();
          settled = true;
          return;
        }
        const upstreamCt = String(r.headers["content-type"] || "").toLowerCase().split(";")[0].trim();
        if (upstreamCt && upstreamCt !== "image/png" && upstreamCt !== "application/octet-stream") {
          r.destroy();
          up.destroy();
          if (!settled && !res.headersSent && !res.writableEnded) res.status(502).end();
          settled = true;
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let magicChecked = false;
        r.on("data", (c: Buffer) => {
          total += c.length;
          if (total > 512 * 1024) {
            r.destroy();
            up.destroy();
            if (!settled && !res.headersSent && !res.writableEnded) res.status(502).end();
            settled = true;
            return;
          }
          chunks.push(c);
          if (!magicChecked && total >= 8) {
            magicChecked = true;
            const head = Buffer.concat(chunks, Math.min(total, 8));
            if (!hasPngHeader(head)) {
              r.destroy();
              up.destroy();
              if (!settled && !res.headersSent && !res.writableEnded) res.status(502).end();
              settled = true;
            }
          }
        });
        r.on("error", () => {
          up.destroy();
          if (!settled && !res.headersSent && !res.writableEnded) res.status(502).end();
          settled = true;
        });
        r.on("aborted", () => {
          if (!settled && !res.headersSent && !res.writableEnded) res.status(502).end();
          settled = true;
        });
        r.on("end", () => {
          if (settled) return;
          settled = true;
          if (total > 512 * 1024) {
            if (!res.headersSent && !res.writableEnded) res.status(502).end();
            return;
          }
          const buf = Buffer.concat(chunks);
          if (!hasPngHeader(buf)) {
            if (!res.headersSent && !res.writableEnded) res.status(502).end();
            return;
          }
          if (skinCache.size > 256) skinCache.clear();
          skinCache.set(cacheKey, { buf, at: Date.now() });
          if (!res.headersSent && !res.writableEnded) {
            res.set("Content-Type", "image/png");
            res.set("Cache-Control", "private, max-age=600");
            res.end(buf);
          }
        });
      },
    );
    const onClientClose = () => {
      if (!settled && !up.destroyed) up.destroy();
    };
    res.once("close", onClientClose);
    up.on("timeout", () => {
      up.destroy();
      if (!settled && !res.headersSent && !res.writableEnded) res.status(504).end();
      settled = true;
    });
    up.on("error", () => {
      if (!settled && !res.headersSent && !res.writableEnded) res.status(502).end();
      settled = true;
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
    let waitingTransport: typeof socket.conn.transport | undefined;
    let frameDue = false;

    function cancelWait() {
      waitingTransport?.removeListener("ready", onWritable);
      waitingTransport = undefined;
      frameDue = false;
    }

    function waitForTransport() {
      const transport = socket.conn?.transport;
      if (transport?.writable !== false || !transport.once || !transport.removeListener) return false;
      if (waitingTransport !== transport) {
        waitingTransport?.removeListener("ready", onWritable);
        waitingTransport = transport;
        transport.once("ready", onWritable);
      }
      return true;
    }

    function onWritable() {
      waitingTransport = undefined;
      const current = session;
      if (!current || current.paused || !socket.connected || !worldReady(current.bot)) return;
      if (!canSendViewerData(socket)) {
        waitForTransport();
      } else if (frameDue && !current.chunks?.needsTurn) {
        pushFrame(current);
      } else {
        const pos = current.bot.entity.position;
        current.chunks?.sync(Math.floor(pos.x / 16), Math.floor(pos.z / 16), current.viewDistance, false);
      }
    }

    const detachSession = () => {
      if (!session) return;
      const s = session;
      session = null;
      s.cleanup();
    };

    const initWorld = (current: ViewerSession) => {
      const { botId, inst, bot } = current;
      const version = String(bot.version || inst.config?.version || "1.12.2");
      const visualMap = getVersionVisualMap(version);
      const pos = bot.entity.position;
      let column: { minY?: number; worldHeight?: number } | null;
      try {
        column = bot.world.getColumn?.(Math.floor(pos.x / 16), Math.floor(pos.z / 16));
      } catch {
        column = null;
      }
      const username = String(bot.username || "");
      current.chunks = new ViewerChunks(socket, bot, visualMap, waitForTransport);
      socket.emit("viewer:init", {
        botId,
        version,
        minY: typeof column?.minY === "number" ? column.minY : typeof bot.game?.minY === "number" ? bot.game.minY : 0,
        worldHeight: typeof column?.worldHeight === "number"
          ? column.worldHeight
          : typeof bot.game?.height === "number" ? bot.game.height : 256,
        skinSig: signSkinToken(botId, authDeps.token),
        palette: Buffer.from(visualMap.paletteBytes),
        self: {
          username,
          hasSkin: !!resolveSkinUrl(botId, bot, username),
          x: round2(pos.x),
          y: round2(pos.y),
          z: round2(pos.z),
          yaw: round3(bot.entity.yaw || 0),
          pitch: round3(bot.entity.pitch || 0),
        },
      });
    };

    const pushFrame = (s: ViewerSession) => {
      if (session !== s || s.paused || !worldReady(s.bot)) return;
      if (!canSendViewerData(socket)) {
        frameDue = true;
        waitForTransport();
        return;
      }
      cancelWait();
      if (!s.chunks) initWorld(s);
      const e = s.bot.entity;
      const p = e.position;
      s.chunks?.sync(Math.floor(p.x / 16), Math.floor(p.z / 16), s.viewDistance);
      if (!canSendViewerData(socket)) {
        frameDue = true;
        waitForTransport();
        return;
      }
      s.frameTick++;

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
      const rawEntities = entityList(s.bot.entities || {});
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

    const startFrames = (current: ViewerSession) => {
      current.frameTimer = setInterval(() => pushFrame(current), FRAME_INTERVAL_MS);
      pushFrame(current);
    };

    const stopFrames = (current: ViewerSession) => {
      cancelWait();
      if (current.frameTimer) clearInterval(current.frameTimer);
      current.frameTimer = null;
      current.chunks?.pause();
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
        if (!inst || !bot || !worldReady(bot)) {
          ack?.({ ok: false, error: "机器人离线或尚未进入世界" });
          return;
        }

        const onChunkChange = (position: any) => {
          if (session === current) current.chunks?.invalidateColumn(position);
        };

        const onBlockUpdate = (oldBlock: any, newBlock: any) => {
          if (session === current) current.chunks?.updateBlock(oldBlock, newBlock);
        };

        const onWorldChange = () => {
          if (session !== current) return;
          cancelWait();
          current.chunks?.pause();
          current.chunks = null;
          current.entitySync = createEntitySyncState();
          current.lastSelf = null;
          current.frameTick = 0;
          for (const key of skinUrlMemo.keys()) {
            if (key.startsWith(`${botId}:`)) skinUrlMemo.delete(key);
          }
        };

        const onEnd = () => {
          if (session === current) {
            socket.emit("viewer:ended", { reason: "bot offline" });
            detachSession();
          }
        };

        const current: ViewerSession = {
          botId,
          inst,
          bot,
          viewDistance: clampDist(payload?.viewDistance),
          chunks: null,
          frameTimer: null,
          lastSelf: null,
          entitySync: createEntitySyncState(),
          paused: false,
          frameTick: 0,
          cleanup: () => {
            stopFrames(current);
            bot.removeListener("spawn", onWorldChange);
            bot.removeListener("respawn", onWorldChange);
            bot.removeListener("chunkColumnLoad", onChunkChange);
            bot.removeListener("chunkColumnUnload", onChunkChange);
            bot.removeListener("blockUpdate", onBlockUpdate);
            bot.removeListener("end", onEnd);
            removeViewerSession(current);
          },
        };

        session = current;
        bot.on("spawn", onWorldChange);
        bot.on("respawn", onWorldChange);
        bot.on("chunkColumnLoad", onChunkChange);
        bot.on("chunkColumnUnload", onChunkChange);
        bot.on("blockUpdate", onBlockUpdate);
        bot.once("end", onEnd);
        addViewerSession(current);

        if (canSendViewerData(socket)) initWorld(current);
        ack?.({ ok: true });
        if (session === current && !current.paused) startFrames(current);
      },
    );

    socket.on("viewer:setDist", (payload: { viewDistance?: number } | undefined) => {
      if (!session) return;
      const next = clampDist(payload?.viewDistance);
      if (next === session.viewDistance) return;
      session.viewDistance = next;
      if (session.paused) return;
      syncBotViewerState(session.botId, session.inst);
      if (!canSendViewerData(socket)) {
        waitForTransport();
      } else if (worldReady(session.bot)) {
        const pos = session.bot.entity.position;
        session.chunks?.sync(Math.floor(pos.x / 16), Math.floor(pos.z / 16), next, false);
      }
    });

    socket.on("viewer:pause", () => {
      if (!session || session.paused) return;
      session.paused = true;
      stopFrames(session);
      syncBotViewerState(session.botId, session.inst);
    });

    socket.on("viewer:resume", () => {
      if (!session?.paused) return;
      session.paused = false;
      syncBotViewerState(session.botId, session.inst);
      startFrames(session);
    });

    socket.on("viewer:leave", () => {
      detachSession();
    });

    socket.on("disconnect", () => {
      detachSession();
    });
  });
}
