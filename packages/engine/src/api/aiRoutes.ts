import type { Express, Request, RequestHandler, Response } from "express";

export function registerAiRoutes(app: Express, authGuard: RequestHandler[]): void {
  app.use("/api/ai", authGuard, (_req: Request, res: Response): void => {
    res.status(410).json({ ok: false, error: "内置 AI 功能已移除" });
  });
}
