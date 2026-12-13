import { decodeChunkPacket, decodePalette, type MeshBatch, VoxelWorldStore } from "./mesher";

/**
 * 极轻量 3D 区块网格 Worker（零 minecraft-data，打包后 < 8 KB）：
 * 在后台线程完成 inflateRaw 解压、体素存储、面剔除与 AO 网格构建，
 * 仅将紧凑 Float32Array/Uint16Array 通过 Transferable 零拷贝回传主线程。
 */

const workerSelf = self as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent) => void) | null;
};

const world = new VoxelWorldStore();
const dirty = new Set<string>();
const nearby: string[] = [];
let flatMode = false;
let currentEpoch = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function markDirty(cx: number, sy: number, cz: number): void {
  dirty.add(`${cx},${sy},${cz}`);
  if (!flushTimer) {
    flushTimer = setTimeout(flushDirty, 8);
  }
}

function* pendingSections() {
  for (const key of nearby) {
    if (dirty.delete(key)) yield key;
  }
  for (const key of dirty) {
    dirty.delete(key);
    yield key;
  }
}

function flushDirty(): void {
  flushTimer = null;
  if (dirty.size === 0 || world.palette.length === 0) return;
  const epoch = currentEpoch;

  const deadline = performance.now() + 10;
  let count = 0;
  for (const key of pendingSections()) {
    const [cx, sy, cz] = key.split(",").map(Number);
    const mesh = world.buildSectionMesh(cx, sy, cz, flatMode);
    if (mesh) {
      const transfers: Transferable[] = [
        mesh.opaqueVerts.buffer,
        mesh.opaqueIndices.buffer,
        mesh.transVerts.buffer,
        mesh.transIndices.buffer,
      ];
      const extraOpaque: MeshBatch[] | undefined = mesh.extraOpaqueBatches;
      const extraTrans: MeshBatch[] | undefined = mesh.extraTransBatches;
      if (extraOpaque) {
        for (const b of extraOpaque) transfers.push(b.verts.buffer, b.indices.buffer);
      }
      if (extraTrans) {
        for (const b of extraTrans) transfers.push(b.verts.buffer, b.indices.buffer);
      }
      workerSelf.postMessage(
        {
          type: "mesh",
          epoch,
          key,
          cx,
          sy,
          cz,
          opaqueVerts: mesh.opaqueVerts,
          opaqueIndices: mesh.opaqueIndices,
          transVerts: mesh.transVerts,
          transIndices: mesh.transIndices,
          ...(extraOpaque ? { extraOpaqueBatches: extraOpaque } : {}),
          ...(extraTrans ? { extraTransBatches: extraTrans } : {}),
        },
        transfers,
      );
    } else {
      workerSelf.postMessage({ type: "meshEmpty", epoch, key });
    }
    if (++count >= 12 || performance.now() >= deadline) break;
  }

  if (dirty.size > 0) {
    flushTimer = setTimeout(flushDirty, 4);
  }
}

workerSelf.onmessage = (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "reset") {
    if (typeof msg.epoch === "number") currentEpoch = msg.epoch;
    else currentEpoch += 1;
    world.clear();
    dirty.clear();
    nearby.length = 0;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    return;
  }

  if (typeof msg.epoch === "number" && msg.epoch !== currentEpoch) {
    return;
  }

  if (msg.type === "focus") {
    nearby.length = 0;
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      for (const dy of [0, 16, -16]) nearby.push(`${msg.cx + dx},${msg.sy + dy},${msg.cz + dz}`);
    }
    return;
  }

  if (msg.type === "raycast") {
    const hit = world.raycast(
      Number(msg.ox),
      Number(msg.oy),
      Number(msg.oz),
      Number(msg.dx),
      Number(msg.dy),
      Number(msg.dz),
      Number(msg.maxDist) || 24,
    );
    workerSelf.postMessage({ type: "raycastResult", epoch: currentEpoch, reqId: msg.reqId, hit });
    return;
  }

  if (msg.type === "palette") {
    world.setPalette(decodePalette(new Uint8Array(msg.bytes)));
    return;
  }

  if (msg.type === "flatMode") {
    const next = !!msg.value;
    if (next !== flatMode) {
      flatMode = next;
      // 仅标脏已加载 section 重建
      if (Array.isArray(msg.keys)) {
        for (const k of msg.keys) dirty.add(String(k));
        if (!flushTimer && dirty.size > 0) flushTimer = setTimeout(flushDirty, 4);
      }
    }
    return;
  }

  if (msg.type === "chunk") {
    try {
      const decoded = decodeChunkPacket(new Uint8Array(msg.bytes));
      const oldSections = world.getChunkSections(decoded.cx, decoded.cz);
      const oldKeys = oldSections ? new Set(oldSections.keys()) : null;

      world.setChunk(decoded);

      // 通知主线程删掉已变空的旧 section，并重建其上下与邻区块贴边 section
      if (oldKeys) {
        for (const oldSy of oldKeys) {
          if (!decoded.sections.has(oldSy)) {
            const k = `${decoded.cx},${oldSy},${decoded.cz}`;
            dirty.delete(k);
            workerSelf.postMessage({ type: "meshEmpty", epoch: currentEpoch, key: k });
            if (decoded.sections.has(oldSy - 16)) markDirty(decoded.cx, oldSy - 16, decoded.cz);
            if (decoded.sections.has(oldSy + 16)) markDirty(decoded.cx, oldSy + 16, decoded.cz);
            const neighbors: Array<[number, number]> = [
              [decoded.cx - 1, decoded.cz],
              [decoded.cx + 1, decoded.cz],
              [decoded.cx, decoded.cz - 1],
              [decoded.cx, decoded.cz + 1],
            ];
            for (const [nx, nz] of neighbors) {
              if (world.getChunkSections(nx, nz)?.has(oldSy)) markDirty(nx, oldSy, nz);
            }
          }
        }
      }

      // 标脏本区块全部非空 section + 4 个相邻区块的同高度 section（保证跨区块无缝剔面）
      for (const sy of decoded.sections.keys()) {
        markDirty(decoded.cx, sy, decoded.cz);
        const neighbors: Array<[number, number]> = [
          [decoded.cx - 1, decoded.cz],
          [decoded.cx + 1, decoded.cz],
          [decoded.cx, decoded.cz - 1],
          [decoded.cx, decoded.cz + 1],
        ];
        for (const [nx, nz] of neighbors) {
          if (world.getChunkSections(nx, nz)?.has(sy)) {
            markDirty(nx, sy, nz);
          }
        }
      }
    } catch {
      workerSelf.postMessage({ type: "chunkError", epoch: currentEpoch });
    }
    return;
  }

  if (msg.type === "unload") {
    const pairs = msg.chunks as Array<[number, number]>;
    if (!Array.isArray(pairs)) return;
    const unloadedChunks = new Set<string>();
    const unloadedSections: Array<[number, number, number]> = [];
    for (const [cx, cz] of pairs) {
      unloadedChunks.add(`${cx},${cz}`);
      const secs = world.getChunkSections(cx, cz);
      if (secs) {
        for (const sy of secs.keys()) {
          const k = `${cx},${sy},${cz}`;
          dirty.delete(k);
          workerSelf.postMessage({ type: "meshEmpty", epoch: currentEpoch, key: k });
          unloadedSections.push([cx, sy, cz]);
        }
      }
      world.removeChunk(cx, cz);
    }
    // P2-33：区块卸载后重建仍在世界中的 4 个水平邻居同高度 section，补齐原本被剔除的边界面
    for (const [cx, sy, cz] of unloadedSections) {
      const neighbors: Array<[number, number]> = [
        [cx - 1, cz],
        [cx + 1, cz],
        [cx, cz - 1],
        [cx, cz + 1],
      ];
      for (const [nx, nz] of neighbors) {
        if (unloadedChunks.has(`${nx},${nz}`)) continue;
        if (world.getChunkSections(nx, nz)?.has(sy)) {
          markDirty(nx, sy, nz);
        }
      }
    }
    return;
  }

  if (msg.type === "blocks") {
    const buf = new Int32Array(msg.bytes);
    for (let i = 0; i + 3 < buf.length; i += 4) {
      const wx = buf[i];
      const wy = buf[i + 1];
      const wz = buf[i + 2];
      const vid = buf[i + 3];
      if (!world.setBlock(wx, wy, wz, vid)) continue;
      const cx = wx >> 4;
      const sy = wy & ~15;
      const cz = wz >> 4;
      markDirty(cx, sy, cz);
      const lx = wx & 15;
      const ly = wy & 15;
      const lz = wz & 15;
      if (lx === 0) markDirty(cx - 1, sy, cz);
      else if (lx === 15) markDirty(cx + 1, sy, cz);
      if (ly === 0) markDirty(cx, sy - 16, cz);
      else if (ly === 15) markDirty(cx, sy + 16, cz);
      if (lz === 0) markDirty(cx, sy, cz - 1);
      else if (lz === 15) markDirty(cx, sy, cz + 1);
    }
  }
};
