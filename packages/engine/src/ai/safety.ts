export class AiError extends Error {}

export function publicError(error: unknown, fallback = "AI 请求失败"): string {
  return error instanceof AiError ? error.message : fallback;
}

const sensitiveText = /\/(?:[\w.-]+:)?(?:login|l|register|reg|changepassword|changepass|unregister|auth|2fa|otp|msg|tell|w|whisper|reply|r)\s|(?:bearer|basic)\s+\S|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|cookie|authorization|密码|口令|验证码|密钥)\s*["']?\s*[:=：]|\bsk-[\w-]{8,}/i;
const address = /https?:\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[a-z0-9-]{1,63}\.[a-z]{2,24}\b|\[[0-9a-f:]+\]:\d+|[a-z]:\\/i;

export function safeText(text: string, limit: number, secrets: readonly string[] = []): string {
  const plain = text.replace(/§./g, "");
  if (sensitiveText.test(plain) || address.test(plain) || secrets.some((secret) => secret && plain.includes(secret))) {
    return "[已隐藏]";
  }
  return text.slice(0, limit);
}
