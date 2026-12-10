import type { LogLine, RulePackLogView } from "@mcbot/protocol";
import { mcPlain } from "@/lib/format";

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function hasUnsafeRegex(pattern: string): boolean {
  if (pattern.length > 220) return true;
  // 禁止反向引用 \1..\9
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "[") {
      i++;
      while (i < pattern.length && pattern[i] !== "]") {
        if (pattern[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (c === "\\") {
      const next = pattern[i + 1];
      if (next >= "1" && next <= "9") return true;
      i++;
    }
  }
  const stack: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") { i++; continue; }
    if (c === "[") {
      i++;
      while (i < pattern.length && pattern[i] !== "]") {
        if (pattern[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (c === "(") stack.push(i);
    else if (c === ")") {
      const start = stack.pop();
      if (start == null) continue;
      const next = pattern[i + 1];
      if (next === "+" || next === "*" || next === "{") {
        let inner = pattern.slice(start + 1, i);
        if (inner.startsWith("?:") || inner.startsWith("?=") || inner.startsWith("?!")) inner = inner.slice(2);
        else if (inner.startsWith("?<=") || inner.startsWith("?<!")) inner = inner.slice(3);
        let depth = 0;
        for (let j = 0; j < inner.length; j++) {
          const ch = inner[j];
          if (ch === "\\") { j++; continue; }
          if (ch === "[") {
            j++;
            while (j < inner.length && inner[j] !== "]") {
              if (inner[j] === "\\") j++;
              j++;
            }
            continue;
          }
          if (ch === "(") depth++;
          else if (ch === ")") depth--;
          if (ch === "+" || ch === "*" || (ch === "?" && !(j > 0 && inner[j - 1] === "(")) || ch === "{" || (ch === "|" && depth === 0)) return true;
        }
      }
    }
  }
  return false;
}

function compilePattern(pattern: string, username: string): RegExp | null {
  if (!pattern || hasUnsafeRegex(pattern)) return null;
  try {
    const resolved = username ? pattern.replace(/\{username\}/g, escapeRe(username)) : pattern;
    return new RegExp(resolved);
  } catch {
    return null;
  }
}

/** 根据规则包的声明式 logView 规则过滤、改写并可选去重合并日志行。 */
export function applyRulePackLogView(logs: LogLine[], view: RulePackLogView, username: string): LogLine[] {
  const includes = (view.include || []).map((p) => compilePattern(p, username)).filter(Boolean) as RegExp[];
  const excludes = (view.exclude || []).map((p) => compilePattern(p, username)).filter(Boolean) as RegExp[];
  const rewrites = (view.rewrite || [])
    .map((rw) => ({ re: compilePattern(rw.match, username), to: rw.to }))
    .filter((rw): rw is { re: RegExp; to: string } => !!rw.re);

  const rows: (LogLine & { repeats?: number; originalText?: string })[] = [];

  for (const line of logs) {
    const isErr = line.level === "error" || line.level === "warn";
    const rawLines = line.text.split(/\r?\n/);
    const kept: string[] = [];

    for (const raw of rawLines) {
      const plain = mcPlain(raw).trim().slice(0, 1000);
      if (!plain) continue;
      if (isErr && view.keepErrors !== false) {
        kept.push(raw);
        continue;
      }
      if (excludes.some((re) => re.test(plain))) continue;
      if (includes.length > 0 && !includes.some((re) => re.test(plain))) continue;

      let outLine = raw;
      for (const { re, to } of rewrites) {
        const m = re.exec(plain);
        if (m) {
          outLine = to.replace(/\$(\d+)/g, (_all, idx) => m[Number(idx)] ?? "");
          break;
        }
      }
      kept.push(outLine);
    }

    if (kept.length === 0) continue;
    const text = kept.join("\n");
    const formatted: LogLine =
      text === line.text ? line : { ...line, text, plain: mcPlain(text), segments: undefined };

    if (view.dedupe && rows.length > 0) {
      const prev = rows[rows.length - 1];
      if ((prev.originalText ?? prev.text) === formatted.text && prev.level === formatted.level) {
        const repeats = (prev.repeats ?? 1) + 1;
        const dedupText = `${formatted.text}（重复 ${repeats} 次）`;
        rows[rows.length - 1] = {
          ...formatted,
          repeats,
          originalText: formatted.text,
          text: dedupText,
          plain: mcPlain(dedupText),
          segments: undefined,
        };
        continue;
      }
    }
    rows.push(formatted);
  }
  return rows;
}
