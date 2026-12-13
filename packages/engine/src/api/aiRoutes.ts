import type { Express, Request, RequestHandler, Response } from "express";
import { generateScript, runAgent } from "../ai/generate";
import { publicError } from "../ai/safety";
import { saveLibraryScript, startCheckedScript } from "../ai/scripts";
import { botManager } from "../botManager";

export function registerAiRoutes(app: Express, authGuard: RequestHandler[]): () => void {
  const pending = new Map<Response, AbortController>();
  let closing = false;

  function unavailable(req: Request, res: Response) {
    if (req.aborted || res.destroyed || res.writableEnded) return true;
    if (!closing) return false;
    res.status(503).json({ error: "引擎正在关停" });
    return true;
  }

  function watchAiClient(req: Request, res: Response) {
    const controller = new AbortController();
    pending.set(res, controller);
    const abort = () => controller.abort();
    req.once("aborted", abort);
    res.once("close", abort);
    res.once("error", abort);
    return {
      signal: controller.signal,
      dispose() {
        pending.delete(res);
        req.off("aborted", abort);
        res.off("close", abort);
        res.off("error", abort);
      },
    };
  }

  app.post("/api/ai/generate/:id", authGuard, async (req: Request, res: Response): Promise<void> => {
    if (unavailable(req, res)) return;
    const client = watchAiClient(req, res);
    try {
      const result = await generateScript(String(req.params.id), req.body?.goal ?? "", client.signal);
      if (!client.signal.aborted) res.json(result);
    } catch (error) {
      if (!client.signal.aborted) res.status(400).json({ error: publicError(error) });
    } finally {
      client.dispose();
    }
  });

  app.post("/api/ai/agent/:id", authGuard, async (req: Request, res: Response): Promise<void> => {
    if (unavailable(req, res)) return;
    const client = watchAiClient(req, res);
    const send = (data: unknown) => {
      if (!client.signal.aborted && !res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    try {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders();
      const result = await runAgent(String(req.params.id), req.body?.goal ?? "", {
        maxRounds: req.body?.maxRounds,
        waitSec: req.body?.waitSec,
        onProgress: (progress) => send({ type: "progress", ...progress }),
        signal: client.signal,
      });
      send({ type: "result", ...result });
    } catch (error) {
      send({ type: "error", message: publicError(error) });
    } finally {
      client.dispose();
      if (!client.signal.aborted && !res.destroyed && !res.writableEnded) res.end();
    }
  });

  app.post("/api/ai/script/:id", authGuard, (req: Request, res: Response): void => {
    if (unavailable(req, res)) return;
    try {
      const body = req.body ?? {};
      const run = body.run !== false;
      const { name, warnings } = saveLibraryScript(body.script ?? body, run);
      const result = run ? startCheckedScript(botManager.getInstance(String(req.params.id)), name) : undefined;
      res.json({
        ok: true, saved: name, started: result?.success === true,
        ...(result?.error && { error: result.error }),
        ...(warnings.length && { warnings }),
      });
    } catch (error) {
      res.status(400).json({ error: publicError(error, "保存脚本失败") });
    }
  });

  return () => {
    closing = true;
    for (const [res, controller] of pending) {
      controller.abort();
      if (res.destroyed || res.writableEnded) continue;
      if (res.headersSent) res.end();
      else res.status(503).json({ error: "引擎正在关停" });
    }
    pending.clear();
  };
}
