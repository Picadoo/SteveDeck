import type { Socket } from "socket.io";
import type { VersionVisualMap } from "./blockVisuals";
import { packChunkColumn, resolveBlockUpdateVisualId } from "./chunkPacker";

const CHUNK_BATCH_SIZE = 4;
const CHUNK_BATCH_BUDGET_MS = 6;
const CHUNK_BATCH_DELAY_MS = 12;
const CHUNK_RETRY_DELAY_MS = 40;
const MAX_BLOCKED_RETRIES = 2;
const BLOCK_FLUSH_MS = 50;
const MAX_PENDING_BLOCKS = 1024;
const MAX_BUFFERED_BYTES = 256 * 1024;
const MAX_BUFFERED_PACKETS = 32;

type ChunkCoord = [number, number];
type BlockUpdate = [number, number, number, number];
interface SentChunk {
  coord: ChunkCoord;
  dirty: boolean;
  blocks?: Map<string, BlockUpdate>;
}

function readBufferSize(source: unknown, field: string, metric: string): number | undefined {
  if (!source || typeof source !== "object") return;
  const buffer = Reflect.get(source, field);
  const value = buffer?.[metric];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function viewerFlow(socket: Socket): "blocked" | "limited" | "ready" {
  const conn = socket.conn;
  const transport = conn?.transport;
  if (!socket.connected || transport?.writable === false || (conn?.readyState && conn.readyState !== "open")) {
    return "blocked";
  }
  const packets = readBufferSize(conn, "writeBuffer", "length");
  const bytes = readBufferSize(transport, "socket", "bufferedAmount");
  if (
    (packets !== undefined && packets >= MAX_BUFFERED_PACKETS) ||
    (bytes !== undefined && bytes >= MAX_BUFFERED_BYTES)
  ) return "blocked";
  if (transport?.writable !== true || packets === undefined || bytes === undefined) return "limited";
  return "ready";
}

export function canSendViewerData(socket: Socket): boolean {
  return viewerFlow(socket) !== "blocked";
}

function spiralOffsets(radius: number): ChunkCoord[] {
  const offsets: ChunkCoord[] = [[0, 0]];
  for (let ring = 1; ring <= radius; ring++) {
    for (let dx = -ring; dx <= ring; dx++) offsets.push([dx, -ring]);
    for (let dz = -ring + 1; dz <= ring; dz++) offsets.push([ring, dz]);
    for (let dx = ring - 1; dx >= -ring; dx--) offsets.push([dx, ring]);
    for (let dz = ring - 1; dz >= -ring + 1; dz--) offsets.push([-ring, dz]);
  }
  return offsets;
}

const ready = new Set<ViewerChunks>();
let batchTimer: ReturnType<typeof setTimeout> | null = null;

export class ViewerChunks {
  private centerCx = 0;
  private centerCz = 0;
  private distance = 0;
  private paused = false;
  private needsSync = true;
  private sentThisFrame = false;
  private blockedRetries = 0;
  private frame = 0;
  private nextRetry = Infinity;
  private readonly missing = new Map<string, { coord: ChunkCoord; due: number; delay: number }>();
  private nearby: string[] = [];
  private readonly queue = new Map<string, ChunkCoord>();
  private readonly sent = new Map<string, SentChunk>();
  private pendingCount = 0;
  private blockTimer: ReturnType<typeof setTimeout> | null = null;
  private blocksDue = false;
  private lastSentBlocks = false;

  constructor(
    private readonly socket: Socket,
    private readonly bot: any,
    private readonly visualMap: VersionVisualMap,
    private readonly waitForTransport: () => boolean = () => false,
  ) {}

  private static runBatch(): void {
    const deadline = performance.now() + CHUNK_BATCH_BUDGET_MS;
    const deferred: ViewerChunks[] = [];
    let attempted = false;
    for (let attempt = 0; attempt < CHUNK_BATCH_SIZE && ready.size; attempt++) {
      const stream = ready.values().next().value!;
      ready.delete(stream);
      if (!stream.hasPending || !stream.bot.world) continue;
      const flow = viewerFlow(stream.socket);
      if (flow === "blocked") {
        if (!stream.waitForTransport() && stream.blockedRetries++ < MAX_BLOCKED_RETRIES) deferred.push(stream);
      } else if (flow === "ready" || !stream.sentThisFrame) {
        attempted = true;
        stream.blockedRetries = 0;
        if (stream.sendNext()) stream.sentThisFrame = true;
        if (stream.hasPending && (flow === "ready" || !stream.sentThisFrame)) {
          if (canSendViewerData(stream.socket)) ready.add(stream);
          else deferred.push(stream);
        }
      }
      if (performance.now() >= deadline) break;
    }
    const delay = attempted || ready.size ? CHUNK_BATCH_DELAY_MS : CHUNK_RETRY_DELAY_MS;
    for (const stream of deferred) ready.add(stream);
    batchTimer = ready.size ? setTimeout(ViewerChunks.runBatch, delay) : null;
  }

  private get hasPending(): boolean {
    return this.blocksDue || this.queue.size > 0;
  }

  get needsTurn(): boolean {
    return !this.sentThisFrame && this.hasPending;
  }

  private schedule(): void {
    if (!this.hasPending || this.paused) return;
    const flow = viewerFlow(this.socket);
    if (flow === "blocked") {
      this.waitForTransport();
      return;
    }
    if (flow === "limited" && this.sentThisFrame) return;
    this.blockedRetries = 0;
    ready.add(this);
    if (!batchTimer) batchTimer = setTimeout(ViewerChunks.runBatch, 0);
  }

  private sendNext(): boolean {
    if (this.blocksDue && (!this.queue.size || !this.lastSentBlocks)) {
      this.flushBlocks();
      this.lastSentBlocks = true;
      return true;
    }
    this.lastSentBlocks = false;
    const key = this.nearby.find(candidate => this.queue.has(candidate)) ?? this.queue.keys().next().value!;
    const coord = this.queue.get(key)!;
    this.queue.delete(key);
    const [cx, cz] = coord;
    let unloaded = false;
    try {
      const column = this.bot.world.getColumn?.(cx, cz);
      if (column) {
        const packed = packChunkColumn(cx, cz, column, this.visualMap);
        this.socket.emit("viewer:chunk", packed);
        this.missing.delete(key);
        this.sent.set(key, { coord, dirty: false });
        return true;
      }
      unloaded = this.sent.delete(key);
      if (unloaded) this.socket.emit("viewer:unload", [coord]);
    } catch {}
    const delay = Math.min(this.inRange(cx, cz, 1) ? 10 : 60, (this.missing.get(key)?.delay ?? 2) * 2);
    const due = this.frame + delay;
    this.missing.set(key, { coord, delay, due });
    this.nextRetry = Math.min(this.nextRetry, due);
    return unloaded;
  }

  private retryMissing(): void {
    this.nextRetry = Infinity;
    for (const [key, retry] of this.missing) {
      if (retry.due <= this.frame) {
        this.queue.set(key, retry.coord);
        retry.due = Infinity;
      } else {
        this.nextRetry = Math.min(this.nextRetry, retry.due);
      }
    }
  }

  private inRange(cx: number, cz: number, radius = this.distance): boolean {
    return Math.abs(cx - this.centerCx) <= radius && Math.abs(cz - this.centerCz) <= radius;
  }

  sync(cx: number, cz: number, distance: number, newFrame = true): void {
    this.paused = false;
    if (newFrame) {
      this.sentThisFrame = false;
      this.frame++;
    }
    if (this.needsSync || cx !== this.centerCx || cz !== this.centerCz || distance !== this.distance) {
      this.needsSync = false;
      this.centerCx = cx;
      this.centerCz = cz;
      this.distance = distance;
      this.queue.clear();
      this.missing.clear();
      this.nextRetry = Infinity;
      this.nearby = [];
      const unload: ChunkCoord[] = [];
      for (const [key, chunk] of this.sent) {
        if (this.inRange(...chunk.coord, chunk.dirty ? distance : distance + 1)) continue;
        this.discardBlocks(chunk);
        this.sent.delete(key);
        unload.push(chunk.coord);
      }
      if (unload.length) this.socket.emit("viewer:unload", unload);
      for (const [dx, dz] of spiralOffsets(distance)) {
        const key = `${cx + dx},${cz + dz}`;
        if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1) this.nearby.push(key);
        const chunk = this.sent.get(key);
        if (!chunk || chunk.dirty) this.queue.set(key, [cx + dx, cz + dz]);
      }
    } else if (this.frame >= this.nextRetry) {
      this.retryMissing();
    }
    this.schedule();
  }

  private discardBlocks(chunk: SentChunk): void {
    if (!chunk.blocks) return;
    this.pendingCount -= chunk.blocks.size;
    if (!this.pendingCount) this.blocksDue = false;
    chunk.blocks = undefined;
  }

  invalidateColumn(position: any): void {
    if (!position) return;
    const cx = Math.floor(position.x / 16);
    const cz = Math.floor(position.z / 16);
    const key = `${cx},${cz}`;
    const chunk = this.sent.get(key);
    if (chunk) {
      this.discardBlocks(chunk);
      chunk.dirty = true;
    }
    if (this.paused) return;
    if (!this.inRange(cx, cz)) {
      if (chunk) this.needsSync = true;
      return;
    }
    if (!this.queue.has(key)) {
      this.queue.set(key, [cx, cz]);
      this.schedule();
    }
  }

  updateBlock(oldBlock: any, newBlock: any): void {
    const position = newBlock?.position || oldBlock?.position;
    if (!position) return;
    const chunk = this.sent.get(`${Math.floor(position.x / 16)},${Math.floor(position.z / 16)}`);
    if (!chunk || chunk.dirty) return;
    const visual = resolveBlockUpdateVisualId(newBlock, this.visualMap);
    if (oldBlock && resolveBlockUpdateVisualId(oldBlock, this.visualMap) === visual) return;
    const bx = position.x | 0;
    const by = position.y | 0;
    const bz = position.z | 0;
    const key = `${bx},${by},${bz}`;
    const duplicate = chunk.blocks?.has(key);
    if (this.paused || (!duplicate && this.pendingCount >= MAX_PENDING_BLOCKS)) {
      this.invalidateColumn(position);
      return;
    }
    chunk.blocks ??= new Map();
    if (!duplicate) this.pendingCount++;
    chunk.blocks.set(key, [bx, by, bz, visual]);
    if (this.blockTimer || this.blocksDue) return;
    this.blockTimer = setTimeout(() => {
      this.blockTimer = null;
      if (!this.pendingCount || this.paused) return;
      this.blocksDue = true;
      this.schedule();
    }, BLOCK_FLUSH_MS);
  }

  private flushBlocks(): void {
    const buffer = Buffer.allocUnsafe(this.pendingCount * 16);
    let offset = 0;
    for (const chunk of this.sent.values()) {
      if (!chunk.blocks) continue;
      for (const update of chunk.blocks.values()) {
        for (const value of update) offset = buffer.writeInt32LE(value, offset);
      }
      this.discardBlocks(chunk);
    }
    this.socket.emit("viewer:blocks", buffer);
  }

  pause(): void {
    this.paused = true;
    this.needsSync = true;
    this.missing.clear();
    this.nextRetry = Infinity;
    ready.delete(this);
    if (!ready.size && batchTimer) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    this.queue.clear();
    if (this.blockTimer) clearTimeout(this.blockTimer);
    this.blockTimer = null;
    for (const chunk of this.sent.values()) {
      if (chunk.blocks) {
        this.discardBlocks(chunk);
        chunk.dirty = true;
      }
    }
  }
}
