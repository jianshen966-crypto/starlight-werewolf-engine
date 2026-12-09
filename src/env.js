/**
 * 环境变量注册表 —— 平台中立，不含任何 node: 内置模块，浏览器可以直接 import。
 *
 * 平台加载器负责把值灌进来，业务代码读值统一走 env("KEY")：
 *   Node    → 入口先 import "./env.node.js"（读 .env 文件）
 *   浏览器  → 入口先 import "./env.browser.js"（读 localStorage / globalThis.WOLF_ENV）
 *
 * 优先级：先灌进来的值不被覆盖 —— 与旧版「命令行 export 优先于 .env」一致。
 */

const store = new Map();

export const envInfo = { loaded: null, keys: [], created: null, source: null };

function nodeEnv() {
  return typeof process !== "undefined" && process.env ? process.env : null;
}

/** 读一个变量；空值一律回退到 fallback */
export function env(key, fallback = "") {
  const v = store.get(key);
  if (v !== undefined && v !== "") return v;
  const pe = nodeEnv();
  if (pe && pe[key]) return pe[key];
  return fallback;
}

export function hasEnv(key) {
  return Boolean(env(key));
}

/**
 * 批量灌值。已有非空值的键不动：
 * 命令行 export 的优先级最高，.env 只负责补缺。
 */
export function applyEnv(pairs) {
  const applied = [];
  const pe = nodeEnv();
  for (const [rawKey, rawVal] of pairs) {
    const key = String(rawKey || "").trim();
    if (!key) continue;
    if (store.get(key)) continue;
    if (pe && pe[key]) continue;
    store.set(key, rawVal == null ? "" : String(rawVal));
    if (!envInfo.keys.includes(key)) envInfo.keys.push(key);
    applied.push(key);
  }
  return applied;
}

/** 无条件写入（浏览器设置面板保存 key 用） */
export function setEnv(key, value) {
  store.set(key, value == null ? "" : String(value));
}

export function removeEnv(key) {
  store.delete(key);
}

/** 解析 .env 文本：容忍 export 前缀、成对引号、行尾注释、# 注释行 */
export function parseEnvText(text) {
  const out = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.length > 1 && /^(["']).*\1$/.test(val)) {
      val = val.slice(1, -1);
    } else {
      val = val.replace(/\s+#.*$/, "").trim();
    }
    if (key) out.push([key, val]);
  }
  return out;
}

/** key 打码，只露前 6 位和后 4 位，避免日志/截图泄漏 */
export function maskKey(key) {
  if (!key) return "";
  if (key.length <= 12) return "***";
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

/** 看起来像没填的占位符（模板刚复制过来那种） */
export function looksPlaceholder(key) {
  return !key || /填你的key|sk-xxxx|your[_-]?key|changeme/i.test(key);
}
