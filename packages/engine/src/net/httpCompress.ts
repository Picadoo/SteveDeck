import zlib from "zlib";
import type { NextFunction, Request, RequestHandler, Response } from "express";

const MIN_BYTES = 1024;
const COMPRESSIBLE_RE = /^(?:text\/(?!event-stream)|application\/(?:json|javascript|ecmascript|xml|wasm)|image\/svg\+xml)/i;

function addVaryAcceptEncoding(res: Response): void {
  const prev = res.getHeader("vary");
  if (!prev) {
    res.setHeader("Vary", "Accept-Encoding");
    return;
  }
  const str = Array.isArray(prev) ? prev.join(", ") : String(prev);
  if (!/\baccept-encoding\b/i.test(str)) {
    res.setHeader("Vary", `${str}, Accept-Encoding`);
  }
}

function weakenEtag(res: Response): void {
  const etag = res.getHeader("etag");
  if (typeof etag === "string" && etag.startsWith('"')) {
    res.setHeader("ETag", `W/${etag}`);
  }
}

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer | null {
  if (chunk == null) return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === "string") return Buffer.from(chunk, encoding || "utf8");
  return null;
}

/**
 * 零外部依赖的 HTTP Gzip 压缩中间件：
 *  - 仅压缩可压缩 MIME（JSON / JS / CSS / HTML / SVG / WASM）且 >= 1KB 的响应；
 *  - 自动跳过二进制图片（皮肤 PNG/贴图）、Range 请求、SSE（text/event-stream）与已有 Content-Encoding；
 *  - 同时支持 res.json/res.send 一次性写入与 express.static 流式分块传输。
 */
export function createHttpCompressMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== "GET" && req.method !== "POST") {
      next();
      return;
    }
    if (!String(req.headers["accept-encoding"] || "").toLowerCase().includes("gzip")) {
      next();
      return;
    }
    if (req.headers.range || req.path.startsWith("/api/ai/agent/")) {
      next();
      return;
    }

    const origWrite = res.write.bind(res) as (...args: any[]) => boolean;
    const origEnd = res.end.bind(res) as (...args: any[]) => Response;

    let decided = false;
    let compressing = false;
    let gz: zlib.Gzip | null = null;
    let endCb: (() => void) | undefined;
    let waitingForGzDrain = false;
    let waitingForResDrain = false;
    let emittingGzDrain = false;

    const canCompressNow = (): boolean => {
      if (res.statusCode !== 200 || res.headersSent || res.getHeader("content-encoding")) return false;
      const ct = String(res.getHeader("content-type") || "");
      return COMPRESSIBLE_RE.test(ct);
    };

    const onRealResDrain = () => {
      if (emittingGzDrain) return;
      waitingForResDrain = false;
      if (gz && !gz.destroyed) gz.resume();
      if (waitingForGzDrain && gz && !gz.destroyed && !gz.writableNeedDrain) {
        waitingForGzDrain = false;
        emittingGzDrain = true;
        try {
          res.emit("drain");
        } finally {
          emittingGzDrain = false;
        }
      }
    };
    res.on("drain", onRealResDrain);

    const detachDrain = () => {
      res.removeListener("drain", onRealResDrain);
    };

    const onClose = () => {
      detachDrain();
      if (gz && !gz.destroyed) gz.destroy();
    };
    res.once("close", onClose);

    (res as any).write = (chunk: unknown, encOrCb?: BufferEncoding | (() => void), cb?: () => void): boolean => {
      const encoding = typeof encOrCb === "string" ? encOrCb : undefined;
      const callback = typeof encOrCb === "function" ? encOrCb : typeof cb === "function" ? cb : undefined;

      if (!decided) {
        decided = true;
        const contentLenRaw = res.getHeader("content-length");
        const contentLen = contentLenRaw != null ? Number(contentLenRaw) : Number.NaN;
        if (canCompressNow() && (!Number.isFinite(contentLen) || contentLen >= MIN_BYTES)) {
          compressing = true;
          addVaryAcceptEncoding(res);
          weakenEtag(res);
          res.setHeader("Content-Encoding", "gzip");
          res.removeHeader("content-length");

          const stream = zlib.createGzip({ level: 6 });
          gz = stream;
          stream.on("data", (out: Buffer) => {
            if (!res.destroyed && !res.writableEnded) {
              if (!origWrite(out)) {
                waitingForResDrain = true;
                stream.pause();
              }
            }
          });
          stream.on("drain", () => {
            if (waitingForGzDrain && !waitingForResDrain && !res.destroyed && !res.writableEnded) {
              waitingForGzDrain = false;
              emittingGzDrain = true;
              try {
                res.emit("drain");
              } finally {
                emittingGzDrain = false;
              }
            }
          });
          stream.on("end", () => {
            detachDrain();
            if (!res.destroyed && !res.writableEnded) {
              if (endCb) origEnd(endCb);
              else origEnd();
            } else {
              endCb?.();
            }
          });
          stream.on("error", () => {
            detachDrain();
            if (!res.destroyed && !res.writableEnded) {
              if (endCb) origEnd(endCb);
              else origEnd();
            } else {
              endCb?.();
            }
          });
        } else {
          detachDrain();
        }
      }

      if (compressing && gz) {
        const buf = toBuffer(chunk, encoding);
        if (!buf) {
          callback?.();
          return true;
        }
        const ok = gz.write(buf, callback);
        if (!ok) waitingForGzDrain = true;
        return ok;
      }
      return origWrite(chunk, encOrCb, cb);
    };

    (res as any).end = (
      chunkOrCb?: unknown,
      encOrCb?: BufferEncoding | (() => void),
      cb?: () => void,
    ): Response => {
      let chunk: unknown;
      let encoding: BufferEncoding | undefined;
      let callback: (() => void) | undefined;

      if (typeof chunkOrCb === "function") {
        callback = chunkOrCb as () => void;
      } else {
        chunk = chunkOrCb;
        if (typeof encOrCb === "string") {
          encoding = encOrCb;
          if (typeof cb === "function") callback = cb;
        } else if (typeof encOrCb === "function") {
          callback = encOrCb;
        }
      }

      if (!decided) {
        decided = true;
        detachDrain();
        const buf = toBuffer(chunk, encoding);
        if (buf && buf.byteLength >= MIN_BYTES && canCompressNow()) {
          addVaryAcceptEncoding(res);
          weakenEtag(res);
          res.setHeader("Content-Encoding", "gzip");
          res.removeHeader("content-length");
          zlib.gzip(buf, { level: 6 }, (err, compressed) => {
            if (res.destroyed || res.writableEnded) {
              callback?.();
              return;
            }
            if (err) {
              res.removeHeader("content-encoding");
              origEnd(buf, callback);
              return;
            }
            if (!res.headersSent) res.setHeader("Content-Length", String(compressed.byteLength));
            origEnd(compressed, callback);
          });
          return res;
        }
        return origEnd(chunkOrCb, encOrCb, cb);
      }

      if (compressing && gz) {
        endCb = callback;
        const buf = toBuffer(chunk, encoding);
        if (buf && buf.byteLength > 0) gz.end(buf);
        else gz.end();
        return res;
      }

      return origEnd(chunkOrCb, encOrCb, cb);
    };

    next();
  };
}
