import crypto from "crypto";
import dns from "dns";
import net from "net";

const DEFAULT_SKIN_HOSTS = [
  "textures.minecraft.net",
  "skins.minecraft.net",
  "sessionserver.mojang.com",
  "crafatar.com",
  "minotar.net",
  "mc-heads.net",
];

function getAllowedSkinHosts(): string[] {
  const extra = String(process.env.ENGINE_SKIN_ALLOWLIST || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return extra.length > 0 ? [...DEFAULT_SKIN_HOSTS, ...extra] : DEFAULT_SKIN_HOSTS;
}

function hostMatchesAllowlist(hostname: string, allowlist: string[]): boolean {
  const h = hostname.toLowerCase();
  for (const allowed of allowlist) {
    if (h === allowed || h.endsWith(`.${allowed}`)) return true;
  }
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = String(rawIp || "").trim().toLowerCase();
  if (!ip) return true;
  if (ip.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(ip.slice(7));
  }
  const v = net.isIP(ip);
  if (v === 4) {
    const parts = ip.split(".").map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && parts[2] === 100))) return true;
    if (a === 203 && b === 0 && parts[2] === 113) return true;
    if (a >= 224) return true;
    return false;
  }
  if (v === 6) {
    const bare = ip.split("%")[0];
    if (bare === "::" || bare === "::1") return true;
    if (bare.startsWith("fc") || bare.startsWith("fd")) return true; // fc00::/7 ULA
    if (/^fe[89ab]/.test(bare)) return true; // fe80::/10 link-local
    if (bare.startsWith("ff")) return true; // multicast
    if (bare.startsWith("2001:db8:")) return true; // documentation
    return false;
  }
  return true;
}

export function isAllowedSkinUrl(rawUrl: string): URL | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  const host = u.hostname.toLowerCase();
  if (!host || net.isIP(host) !== 0) return null;
  if (!hostMatchesAllowlist(host, getAllowedSkinHosts())) return null;
  return u;
}

export async function lookupSafeSkinAddress(hostname: string): Promise<{ address: string; family: 4 | 6 } | null> {
  try {
    const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    if (!Array.isArray(records) || records.length === 0) return null;
    for (const rec of records) {
      if (!rec?.address || isPrivateOrReservedIp(rec.address)) {
        return null;
      }
    }
    const first = records[0];
    return { address: first.address, family: first.family === 6 ? 6 : 4 };
  } catch {
    return null;
  }
}

export function signSkinToken(botId: string, secret: string, expMs = Date.now() + 2 * 60 * 60 * 1000): string {
  const expStr = String(Math.floor(expMs));
  const mac = crypto.createHmac("sha256", secret).update(`${botId}:${expStr}`).digest("hex");
  return `${expStr}.${mac}`;
}

export function verifySkinToken(
  botId: string,
  sig: string,
  secret: string,
  safeEqualFn: (a: string, b: string) => boolean,
): boolean {
  if (!sig || !botId || !secret) return false;
  const dot = sig.indexOf(".");
  if (dot <= 0) return false;
  const expStr = sig.slice(0, dot);
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = signSkinToken(botId, secret, exp);
  return safeEqualFn(sig, expected);
}

export function hasPngHeader(buf: Buffer): boolean {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return false;
  return (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}
