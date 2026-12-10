// DeepSeek 客户端：JSON 输出、关闭思考模式、超时重试、用量统计
// 平台无关：值统一从 env.js 注册表读，Node / 浏览器共用这一份代码
import { env } from "./env.js";
import { CONFIG } from "./config.js";

// 延迟解析：平台加载器只要在本模块被调用前跑完就行，不再依赖 import 顺序
const baseUrl = () => env("DEEPSEEK_BASE_URL", "https://api.deepseek.com").replace(/\/+$/, "");
const endpoint = () => `${baseUrl()}/chat/completions`;

export const stats = { calls: 0, ok: 0, failed: 0, prompt: 0, completion: 0, cacheHit: 0 };

export function hasKey() {
  return Boolean(env("DEEPSEEK_API_KEY"));
}

export class NoKeyError extends Error {
  constructor() {
    super("未设置 DEEPSEEK_API_KEY");
    this.code = "NO_KEY";
  }
}

async function once(body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env("DEEPSEEK_API_KEY")}`,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

function pickJSON(content) {
  if (!content) return null;
  try {
    return JSON.parse(content);
  } catch {
    // 模型偶尔会包一层 ```json
    const m = content.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      return JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
}

/**
 * 调用一次并返回解析后的 JSON 对象；失败抛错，由调用方降级。
 */
export async function chatJSON({ system, user, temperature = CONFIG.temperature, maxTokens = CONFIG.maxOutputTokens }) {
  if (!hasKey()) throw new NoKeyError();

  const body = {
    model: env("DEEPSEEK_MODEL", CONFIG.model),
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    // 关闭思考模式：一句 30 字的台词不需要长推理，开着会每句多等数秒
    thinking: { type: "disabled" },
    response_format: { type: "json_object" },
    temperature,
    max_tokens: maxTokens,
    stream: false,
  };

  stats.calls += 1;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const data = await once(body, 25000);
      const u = data.usage || {};
      stats.prompt += u.prompt_tokens || 0;
      stats.completion += u.completion_tokens || 0;
      stats.cacheHit += u.prompt_cache_hit_tokens || 0;
      const parsed = pickJSON(data.choices?.[0]?.message?.content);
      if (!parsed) throw new Error("返回内容不是合法 JSON");
      // 只在解析成功后计一次成功：重试成功时不能重复累加（否则 ok 会大于 calls）
      stats.ok += 1;
      return parsed;
    } catch (e) {
      lastErr = e;
      if (e.status === 401 || e.status === 402) break; // 鉴权/余额问题，重试无意义
    }
  }
  stats.failed += 1;
  throw lastErr;
}

export function costCNY(peak = false) {
  const p = peak ? CONFIG.pricePeak : CONFIG.price;
  const missTokens = Math.max(0, stats.prompt - stats.cacheHit);
  const usd =
    (missTokens / 1e6) * p.inMiss +
    (stats.cacheHit / 1e6) * p.inHit +
    (stats.completion / 1e6) * p.out;
  return { usd, cny: usd * 7.1 };
}
