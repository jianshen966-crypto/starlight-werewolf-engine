/**
 * 浏览器平台加载器：BYOK —— key 只存在这台设备的 localStorage，不上传任何服务器。
 *
 * 用法（单文件版打包时）：
 *   import "./env.browser.js";
 *   // 家长在设置面板粘贴 key → saveKey("sk-xxx")
 *   // 没 key / key 失效 → 业务侧降级到预录版，不做任何报错
 */
import { applyEnv, envInfo, setEnv } from "./env.js";

export const STORAGE_KEYS = [
  "DEEPSEEK_API_KEY",
  "DEEPSEEK_MODEL",
  "DEEPSEEK_BASE_URL",
  "WOLF_TEMPERATURE",
];

function storage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    // Safari 隐私模式 / file:// 下可能直接抛错
    return null;
  }
}

// 打包时可以写死一份默认配置（绝不含 key）
if (globalThis.WOLF_ENV && typeof globalThis.WOLF_ENV === "object") {
  applyEnv(Object.entries(globalThis.WOLF_ENV));
}

const box = storage();
if (box) {
  for (const k of STORAGE_KEYS) {
    const v = box.getItem(k);
    if (v) applyEnv([[k, v]]);
  }
  envInfo.source = "浏览器 localStorage";
} else {
  envInfo.source = "浏览器（无 localStorage，仅本局有效）";
}

/** 保存 key：先写内存，再尽力持久化（隐私模式下持久化会失败，不影响本局） */
export function saveKey(key) {
  const v = String(key || "").trim();
  setEnv("DEEPSEEK_API_KEY", v);
  const b = storage();
  if (b) {
    try {
      if (v) b.setItem("DEEPSEEK_API_KEY", v);
      else b.removeItem("DEEPSEEK_API_KEY");
    } catch {
      /* 存不下就算了 */
    }
  }
  return v;
}

export function clearKey() {
  saveKey("");
}

/** 给 UI 用：当前设备有没有可用 key（不返回 key 本身） */
export function storedKeyState() {
  const b = storage();
  if (!b) return { stored: false, reason: "该浏览器不支持本地存储" };
  const v = b.getItem("DEEPSEEK_API_KEY");
  return { stored: Boolean(v), reason: v ? "" : "还没有填入 key" };
}
