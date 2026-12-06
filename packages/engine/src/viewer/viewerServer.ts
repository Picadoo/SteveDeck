import http from "http";
import https from "https";
import type { Express, Request, Response } from "express";
import type { Server as IOServer, Socket } from "socket.io";
import type { HandshakeAuth } from "@mcbot/protocol";
import { botManager } from "../botManager";
import { getVersionVisualMap, type VersionVisualMap } from "./blockVisuals";
import { packChunkColumn, resolveBlockUpdateVisualId } from "./chunkPacker";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { entityDisplayName, hologramNameFor, isArmorStand, stripMcCodes } = require("../utils/entityName");

/**
 * 极简自研 3D 视角服务端（单端口、零 prismarine-viewer、二进制压缩流）：
 *  - 复用引擎主端口的 Socket.IO `/viewer` 命名空间，共享令牌鉴权与限流，不再需要 8800-8803 端口池；
 *  - 区块采用「局部调色板位打包 + deflateRaw」二进制流式推送（由近及远螺旋加载），较原版省流量 95%+；
 *  - 实体与位置 10 Hz 合帧节流 + 视距裁剪 + 静止去噪，屏蔽无用盔甲架/经验球；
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

// 忽略的纯装饰/噪音实体
const IGNORED_ENTITIES = new Set([
  "armor_stand",
  "experience_orb",
  "area_effect_cloud",
  "item_frame",
  "glow_item_frame",
  "painting",
  "marker",
  "text_display",
  "block_display",
  "item_display",
]);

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

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// 实体类别编码（供前端按类型选造型/配色）
// 0=player, 1=hostile, 2=passive, 3=item, 4=other
const HOSTILE_HINTS = [
  "zombie",
  "skeleton",
  "creeper",
  "spider",
  "enderman",
  "witch",
  "slime",
  "phantom",
  "drowned",
  "pillager",
  "vindicator",
  "ravager",
  "blaze",
  "ghast",
  "piglin",
  "hoglin",
  "warden",
  "wither",
  "dragon",
  "shulker",
  "guardian",
  "magma",
  "silverfish",
  "vex",
];
const PASSIVE_HINTS = [
  "cow",
  "pig",
  "sheep",
  "chicken",
  "villager",
  "horse",
  "donkey",
  "wolf",
  "cat",
  "ocelot",
  "rabbit",
  "fox",
  "bee",
  "turtle",
  "squid",
  "dolphin",
  "iron_golem",
  "snow_golem",
  "allay",
  "axolotl",
  "goat",
  "frog",
  "camel",
  "llama",
  "panda",
  "parrot",
];

function classifyEntity(e: any): number {
  const name = String(e?.name || "").toLowerCase();
  if (e?.type === "player" || name === "player") return 0;
  if (name === "item" || e?.type === "object" || e?.objectType === "Item") return 3;
  if (HOSTILE_HINTS.some((h) => name.includes(h))) return 1;
  if (PASSIVE_HINTS.some((h) => name.includes(h))) return 2;
  return 4;
}

function getSkinUrl(bot: any, username: string | undefined): string | null {
  if (!username || !bot?.players) return null;
  const url = bot.players[username]?.skinData?.url;
  return typeof url === "string" && /^https?:\/\//.test(url) ? url : null;
}

interface TrackedEntityState {
  x: number;
  y: number;
  z: number;
  yaw: number;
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
  pendingBlocks: number[]; // [x, y, z, visualId, ...]
  lastSelf: [number, number, number, number, number] | null;
  knownEntities: Map<number, TrackedEntityState>;
  cleanup: () => void;
}

// 每个 bot 当前活跃的视角会话数（驱动 _viewerActive，通知 packetFilter 放行实体/光照包）
const activeCountByBot = new Map<string, number>();

function incActive(botId: string, inst: { _viewerActive?: boolean }): void {
  const next = (activeCountByBot.get(botId) || 0) + 1;
  activeCountByBot.set(botId, next);
  inst._viewerActive = true;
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
  // ===== 玩家皮肤缓存代理（无 CORS 烦恼，10 分钟内存缓存） =====
  const skinCache = new Map<string, { buf: Buffer; at: number }>();
  app.get("/api/viewer/skin/:botId/:username", (req: Request, res: Response): void => {
    const botId = String(req.params.botId || "");
    const username = String(req.params.username || "");
    const inst = botManager.getInstance(botId);
    const url = getSkinUrl(inst?.bot, username);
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
      const key = `${cx},${cz}`;
      if (s.sentChunks.has(key) || s.queuedSet.has(key)) return;
      s.queuedSet.add(key);
      s.chunkQueue.push([cx, cz]);
      pumpChunks(s);
    };

    const pumpChunks = (s: ViewerSession) => {
      if (s.queueTimer || s.chunkQueue.length === 0) return;
      const runBatch = () => {
        s.queueTimer = null;
        if (session !== s || !socket.connected || !s.bot?.world) return;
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
        if (s.chunkQueue.length > 0 && session === s && socket.connected) {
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

      // 1. 卸载超出视距的已发区块
      const toUnload: Array<[number, number]> = [];
      for (const key of s.sentChunks) {
        const [kx, kz] = key.split(",").map(Number);
        if (Math.abs(kx - cx) > s.viewDistance || Math.abs(kz - cz) > s.viewDistance) {
          s.sentChunks.delete(key);
          toUnload.push([kx, kz]);
        }
      }
      if (toUnload.length > 0) {
        socket.emit("viewer:unload", toUnload);
      }

      // 2. 按螺旋由近及远入队缺失区块
      for (const [dx, dz] of spiralOffsets(s.viewDistance)) {
        enqueueChunk(s, cx + dx, cz + dz);
      }
    };

    const flushPendingBlocks = (s: ViewerSession) => {
      s.blockFlushTimer = null;
      if (session !== s || !socket.connected || s.pendingBlocks.length === 0) return;
      const arr = s.pendingBlocks;
      s.pendingBlocks = [];
      const buf = Buffer.allocUnsafe(arr.length * 4);
      for (let i = 0; i < arr.length; i++) {
        buf.writeInt32LE(arr[i], i * 4);
      }
      socket.emit("viewer:blocks", buf);
    };

    const pushFrame = (s: ViewerSession) => {
      if (session !== s || !socket.connected || !s.bot?.entity) return;
      const e = s.bot.entity;
      const p = e.position;
      if (!p) return;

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
      const added: Array<[number, number, number, number, number, number, number, number, string, number, string?]> = [];
      const moved: Array<[number, number, number, number, number]> = [];
      const seenIds = new Set<number>();

      const rawEntities = Object.values(s.bot.entities || {}) as any[];
      // 先收集附近带名牌的盔甲架全息文字（仅用于补充 NPC/生物显示名，盔甲架本体不下发渲染）
      const stands: Array<{ pos: any; name: string }> = [];
      for (const ent of rawEntities) {
        if (!ent || ent === e || !ent.position || !isArmorStand(ent)) continue;
        const dx = ent.position.x - p.x;
        const dz = ent.position.z - p.z;
        if (dx * dx + dz * dz > maxDistSq) continue;
        const sn = entityDisplayName(ent, "");
        if (sn) stands.push({ pos: ent.position, name: sn });
      }

      for (const ent of rawEntities) {
        if (!ent || ent === e || !ent.position) continue;
        const ename = String(ent.name || "").toLowerCase();
        if (IGNORED_ENTITIES.has(ename)) continue;

        const dx = ent.position.x - p.x;
        const dz = ent.position.z - p.z;
        if (dx * dx + dz * dz > maxDistSq) continue;

        const id = Number(ent.id);
        if (!Number.isFinite(id)) continue;
        seenIds.add(id);

        const ex = round2(ent.position.x);
        const ey = round2(ent.position.y);
        const ez = round2(ent.position.z);
        const eyaw = round3(ent.yaw || 0);

        const prev = s.knownEntities.get(id);
        if (!prev) {
          s.knownEntities.set(id, { x: ex, y: ey, z: ez, yaw: eyaw });
          const kind = classifyEntity(ent);
          const w = round2(Number(ent.width) || (kind === 3 ? 0.35 : 0.6));
          const h = round2(Number(ent.height) || (kind === 3 ? 0.35 : 1.8));
          const skinLookupName = kind === 0 ? String(ent.username || "") : "";
          const hasSkin = kind === 0 && getSkinUrl(s.bot, skinLookupName) ? 1 : 0;

          let displayName = "";
          if (kind === 0) {
            const holo = hologramNameFor(ent, stands) || "";
            const custom = entityDisplayName(ent, "");
            const rawUser = stripMcCodes(skinLookupName).trim();
            const cleanCustom = /^cit-[0-9a-f]+$/i.test(custom) ? "" : custom;
            const cleanUser = /^cit-[0-9a-f]+$/i.test(rawUser) ? "" : rawUser;
            displayName = (holo || cleanCustom || cleanUser || "NPC").slice(0, 32);
          } else if (kind !== 3) {
            const holo = hologramNameFor(ent, stands) || "";
            const rawCustom = ent.metadata?.[2] != null || ent.customName != null ? entityDisplayName(ent, "") : "";
            const cleanCustom = /^cit-[0-9a-f]+$/i.test(rawCustom) ? "" : rawCustom;
            if (holo || cleanCustom) {
              displayName = (holo || cleanCustom).slice(0, 32);
            } else if (ename === "villager") {
              displayName = "村民";
            }
          }

          const tuple: [number, number, number, number, number, number, number, number, string, number, string?] = [
            id,
            kind,
            ex,
            ey,
            ez,
            eyaw,
            w,
            h,
            displayName,
            hasSkin,
          ];
          if (hasSkin && skinLookupName && skinLookupName !== displayName) {
            tuple.push(skinLookupName);
          }
          added.push(tuple);
        } else if (
          Math.abs(ex - prev.x) >= 0.03 ||
          Math.abs(ey - prev.y) >= 0.03 ||
          Math.abs(ez - prev.z) >= 0.03 ||
          Math.abs(eyaw - prev.yaw) >= 0.05
        ) {
          prev.x = ex;
          prev.y = ey;
          prev.z = ez;
          prev.yaw = eyaw;
          moved.push([id, ex, ey, ez, eyaw]);
        }
      }

      const removed: number[] = [];
      for (const id of s.knownEntities.keys()) {
        if (!seenIds.has(id)) {
          s.knownEntities.delete(id);
          removed.push(id);
        }
      }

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
            // 新加载或重刷区块：移除旧已发标记并重新排队
            session.sentChunks.delete(`${lcx},${lcz}`);
            enqueueChunk(session, lcx, lcz);
          }
        };

        const onBlockUpdate = (oldBlock: any, newBlock: any) => {
          if (!session || session.bot !== bot) return;
          const bp = newBlock?.position || oldBlock?.position;
          if (!bp) return;
          const bcx = Math.floor(bp.x / 16);
          const bcz = Math.floor(bp.z / 16);
          if (!session.sentChunks.has(`${bcx},${bcz}`)) return;
          const vid = resolveBlockUpdateVisualId(newBlock, visualMap);
          session.pendingBlocks.push(bp.x | 0, bp.y | 0, bp.z | 0, vid);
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
          pendingBlocks: [],
          lastSelf: null,
          knownEntities: new Map(),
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
        incActive(botId, inst);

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
            hasSkin: !!getSkinUrl(bot, uname),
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
