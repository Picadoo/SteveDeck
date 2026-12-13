// 消息监听的纯解析逻辑（从 message_monitor.js 抽出，便于单测）：
// 中文单位数字解析 + 洗色码。数值抽取是「金币/经验/材料」统计的核心，解析错会让整份统计悄悄失真。


const UNITS = { 千: 1e3, 万: 1e4, 亿: 1e8, 兆: 1e12, 万亿: 1e12, 京: 1e16 };

/** 解析带中文单位/逗号的数字："162.41亿"→1.6241e10  "50.31兆"→5.031e13  "1,500,000"→1500000。无数字返回 null。 */
function parseNum(str) {
  if (str == null) return null;
  const raw = String(str);
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return parseFloat(raw);
  const text = raw.includes(',') ? raw.replace(/,/g, '') : raw;
  const m = /(-?\d+(?:\.\d+)?)\s*(万亿|京|千|万|亿|兆)?/.exec(text);
  if (!m) return null;
  let v = parseFloat(m[1]);
  if (Number.isNaN(v)) return null;
  if (m[2] && UNITS[m[2]]) v *= UNITS[m[2]];
  return v;
}

/** 去 Minecraft § 色码/格式码（§ 后任意一个字符）；对 null/undefined 安全返回 ""。 */
function stripColor(s) {
  const text = String(s ?? '');
  return text.includes('§') ? text.replace(/§./gi, '') : text;
}

function monitorText(value) {
  const raw = String(value ?? '');
  const text = stripColor(raw);
  if (raw.length <= 1000) return text;
  return Buffer.from(text.slice(0, 1000), 'utf16le').toString('utf16le');
}

const monitorKeyCounts = new WeakMap();

function ensureMonitorKey(dict, key, createValue) {
  if (Object.hasOwn(dict, key)) return dict[key];
  let count = monitorKeyCounts.get(dict);
  if (count === undefined) {
    count = Object.keys(dict).length;
    if (count >= 500) monitorKeyCounts.set(dict, count);
  }
  if (count >= 500) return undefined;
  const value = createValue();
  Object.defineProperty(dict, key, { value, enumerable: true, configurable: true, writable: true });
  monitorKeyCounts.set(dict, count + 1);
  return value;
}

module.exports = { parseNum, stripColor, monitorText, UNITS, ensureMonitorKey };
