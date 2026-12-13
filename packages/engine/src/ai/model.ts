import * as fs from "fs";
import { dataPath } from "../config/paths";
import { AiError } from "./safety";

export interface AiConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
}

const configFile = () => dataPath("ai-config.json");
const defaults = { baseUrl: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "" };

function endpoint(raw: string): string {
  const text = raw.trim();
  if (!/^https?:\/\//i.test(text) || text.length > 300 || /[\s?#\\]/.test(text)) return "";
  try {
    const url = new URL(text);
    if (url.username || url.password) return "";
    return url.href.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function loadAiConfig(): AiConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(), "utf8").replace(/^\uFEFF/, ""));
    const baseUrl = endpoint(String(raw.baseUrl ?? defaults.baseUrl));
    if (baseUrl) {
      return { baseUrl, model: String(raw.model || defaults.model), apiKey: String(raw.apiKey || "") };
    }
  } catch {}
  return { ...defaults };
}

export function saveAiConfig(patch: Partial<AiConfig>): AiConfig {
  const current = loadAiConfig();
  const baseUrl = endpoint(patch.baseUrl ?? current.baseUrl);
  if (!baseUrl) return current;
  const sameOrigin = new URL(baseUrl).origin === new URL(current.baseUrl).origin;
  const key = patch.apiKey?.trim();
  const next: AiConfig = {
    baseUrl,
    model: (patch.model ?? current.model).trim() || defaults.model,
    apiKey: key === "-" ? "" : key || (sameOrigin ? current.apiKey : ""),
  };
  const file = configFile();
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  return next;
}

export type ChatMsg = { role: "system" | "user" | "assistant"; content: string };

const maxResponseBytes = 256 * 1024;

async function readContent(response: Response, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!response.ok) {
    if (response.status === 401) throw new AiError("API Key 无效（401）");
    if (response.status === 402) throw new AiError("API 余额不足（402）");
    throw new AiError(`AI 接口错误 ${response.status}`);
  }
  if (!response.body) throw new AiError("AI 返回为空");
  if (Number(response.headers.get("content-length")) > maxResponseBytes) throw new AiError("AI 响应过大");
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) {
        cancel();
        throw new AiError("AI 响应过大");
      }
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  const content = JSON.parse(body + decoder.decode())?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new AiError("AI 返回为空");
  if (content.length > 65536) throw new AiError("AI 脚本过长");
  return content;
}

export async function callModel(cfg: AiConfig, messages: ChatMsg[], signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new AiError("请求已取消");
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, 90_000);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: cfg.model, messages, temperature: 0.3, response_format: { type: "json_object" } }),
      signal: controller.signal,
    });
    const content = await readContent(response, controller.signal);
    controller.signal.throwIfAborted();
    return content;
  } catch (error) {
    if (signal?.aborted) throw new AiError("请求已取消");
    if (controller.signal.aborted) throw new AiError("AI 接口超时（90 秒）");
    controller.abort();
    if (error instanceof AiError) throw error;
    throw new AiError(error instanceof SyntaxError ? "AI 响应解析失败" : "AI 接口不可达或读取失败");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
