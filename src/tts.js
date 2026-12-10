// 服务端语音合成：6 个角色的固定音色 + 现场合成 AI 台词
//
// 为什么放服务端而不是让平板自己念：
// 1) 平板（尤其 iPad Safari）中文只有一两个系统音色，6 个角色听起来一模一样，孩子分不清谁在说话；
// 2) AI 台词是每局现生成的，不可能预先打包，必须现场合。
// 这里用的是微软 Edge 那套神经语音（和原版游戏里 110 条预录音同源），零依赖，不需要装 ffmpeg / python。
import crypto from "node:crypto";
import { connectWs } from "./wss.js";
import { secMsGec, GEC_VERSION, TRUSTED_CLIENT_TOKEN } from "./gec.js";

const WSS = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0";

/** 角色音色：和原版游戏的人物性格一一对应（软糯/精神/沉稳/憨厚/慵懒/反差） */
export const VOICES = {
  narrator: { name: "zh-CN-XiaoxiaoNeural", rate: "+0%", pitch: "+0Hz" },
  // p1 = 小主角的座位。原来用 Xiaoxiao（和主持人同一个底嗓，只抬了音高），
  // 孩子在场上听起来像"主持人在替他念稿"，一句话就把沉浸感戳破了。
  // 换成少年音 Yunxia + 抬高音高，和主持人是两个完全不同的嗓音。
  // （Web Speech 的 Xiaoshuang 儿童音色在这套接口上会被拒，实测 1007 直接关连接）
  p1: { name: "zh-CN-YunxiaNeural", rate: "+6%", pitch: "+30Hz" },
  p2: { name: "zh-CN-YunxiNeural", rate: "+10%", pitch: "+14Hz" },
  p3: { name: "zh-CN-YunjianNeural", rate: "-2%", pitch: "-8Hz" },
  p4: { name: "zh-CN-YunyangNeural", rate: "-8%", pitch: "-16Hz" },
  p5: { name: "zh-CN-XiaoyiNeural", rate: "-10%", pitch: "+8Hz" },
  p6: { name: "zh-CN-liaoning-XiaobeiNeural", rate: "+4%", pitch: "+0Hz" },
};

export const voiceForSeat = (id) => VOICES[`p${id}`] || VOICES.narrator;

export const ttsStats = { calls: 0, ok: 0, failed: 0, cached: 0, bytes: 0, ms: 0 };

const CACHE_MAX = 400;
const cache = new Map(); // key → Buffer
const inflight = new Map(); // key → Promise<Buffer>

const cacheKey = (text, v) => crypto.createHash("sha1").update(`${v.name}|${v.rate}|${v.pitch}|${text}`).digest("hex");

function remember(key, buf) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(key, buf);
}

const esc = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

function jsDateStamp() {
  const D = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${D[d.getUTCDay()]} ${M[d.getUTCMonth()]} ${p(d.getUTCDate())} ${d.getUTCFullYear()} ${p(
    d.getUTCHours()
  )}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;
}

async function once(text, v, timeoutMs) {
  const requestId = crypto.randomUUID().replace(/-/g, "");
  const url =
    `${WSS}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
    `&ConnectionId=${requestId}&Sec-MS-GEC=${secMsGec()}&Sec-MS-GEC-Version=${GEC_VERSION}`;
  const ws = await connectWs(
    url,
    {
      Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
      "User-Agent": UA,
      Pragma: "no-cache",
      "Cache-Control": "no-cache",
      Cookie: `muid=${crypto.randomBytes(16).toString("hex").toUpperCase()};`,
    },
    timeoutMs
  );

  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      if (err) reject(err);
      else resolve(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => done(new Error("tts timeout")), timeoutMs);

    ws.on("binary", (payload) => {
      // 二进制帧：<2字节头长><header 文本><mp3 数据>。注意头文本以 \r\n 结尾，
      // 没有空行分隔，所以必须按前面的长度切，不能去 indexOf("\r\n\r\n")。
      if (payload.length < 3) return;
      const headerLen = payload.readUInt16BE(0);
      const start = 2 + headerLen;
      if (start < payload.length) chunks.push(payload.subarray(start));
    });
    ws.on("text", (raw) => {
      const s = raw.toString("utf8");
      if (/Path:turn\.end/.test(s)) done(chunks.length ? null : new Error("tts empty audio"));
      else if (/Path:error/i.test(s)) done(new Error(`tts error: ${s.slice(0, 160)}`));
    });
    ws.on("close", (c) => {
      if (!settled && chunks.length) done(null);
      else if (!settled) done(new Error(`tts closed early (${c && c.code})`));
    });
    ws.on("error", (e) => done(e));

    ws.sendText(
      `X-Timestamp:${jsDateStamp()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
        `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`
    );
    const ssml =
      `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>` +
      `<voice name='${v.name}'><prosody pitch='${v.pitch}' rate='${v.rate}' volume='+0%'>${esc(text)}</prosody></voice></speak>`;
    ws.sendText(
      `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${jsDateStamp()}Z\r\nPath:ssml\r\n\r\n${ssml}`
    );
  });
}

/**
 * 合成一句话，返回 mp3 Buffer。同一句话并发请求只打一次接口。
 */
export async function synth(text, voiceKeyOrObj = "narrator", { timeoutMs = 15000 } = {}) {
  const clean = String(text || "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!clean) throw new Error("空文本");
  const v = typeof voiceKeyOrObj === "string" ? VOICES[voiceKeyOrObj] || VOICES.narrator : voiceKeyOrObj;
  const key = cacheKey(clean, v);

  const hit = cache.get(key);
  if (hit) {
    ttsStats.cached += 1;
    return hit;
  }
  const running = inflight.get(key);
  if (running) return running;

  const job = (async () => {
    const t0 = Date.now();
    ttsStats.calls += 1;
    let buf;
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        buf = await once(clean, v, timeoutMs);
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!buf) {
      ttsStats.failed += 1;
      throw lastErr || new Error("tts failed");
    }
    ttsStats.ok += 1;
    ttsStats.bytes += buf.length;
    ttsStats.ms += Date.now() - t0;
    remember(key, buf);
    return buf;
  })();

  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

/** 预热：不阻塞地先把声音合成好，等前端来取时直接命中缓存 */
export function prefetch(text, voiceKey) {
  synth(text, voiceKey).catch(() => {});
}

export function ttsHealth() {
  return {
    ok: ttsStats.ok > 0 || ttsStats.calls === 0,
    calls: ttsStats.calls,
    failed: ttsStats.failed,
    cached: ttsStats.cached,
    avgMs: ttsStats.ok ? Math.round(ttsStats.ms / ttsStats.ok) : 0,
    cacheSize: cache.size,
    voices: Object.keys(VOICES).length,
  };
}
