#!/usr/bin/env node
// 单端口 HTTP 服务：把 DeepSeek 编排层搬到云端，平板只跟这个服务说话，key 永远不出服务器
import "./env.node.js"; // 必须是第一行：先把 .env 灌进注册表

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { playGame } from "./game.js";
import { hasKey, stats, costCNY } from "./llm.js";
import { CONFIG } from "./config.js";
import { env, envInfo, maskKey, looksPlaceholder } from "./env.js";
import { synth, prefetch, voiceForSeat, ttsHealth } from "./tts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");

const PORT = Number(env("PORT", "3000")) || 3000;
const MAX_PER_HOUR = Number(env("WOLF_MAX_GAMES_PER_HOUR", "12")); // 全局每小时局数上限（护住余额）
const MAX_PER_IP_HOUR = Number(env("WOLF_MAX_PER_IP_HOUR", "4")); // 单个来源每小时局数上限
const GAME_TTL_MS = 30 * 60 * 1000;
// 等孩子做决定的最长时间。给足（小朋友会犹豫），但不能无限等
const ASK_TIMEOUT_MS = Number(env("WOLF_ASK_TIMEOUT_MS", "180000"));
// 小幽灵那一步只等 45 秒：他已经出局，不该让五个活人陪着一起等
const GHOST_TIMEOUT_MS = Number(env("WOLF_GHOST_TIMEOUT_MS", "45000"));

// ---- 僵尸局回收 ----
// 全局只有一把"同时只跑一局"的锁。页面关掉、iPad 息屏、或者干脆是上一轮遗留的对局，
// 都会让这局继续用 AI 兜底演下去（每一步还等满 180 秒超时），锁一直不放 ——
// 下一个人点开始就只会看到"台上一局还没演完"。
//
// 孩子这一端的要求是"关掉就停、随时能重开"，所以判定分四层，从快到慢：
//   1. 关页信标（sendBeacon）到达 —— 立刻判死。这是"关掉即停止"的主路径；
//   2. 心跳断 30 秒 —— 页面被系统挂起 / 断网 / 直接杀进程，信标没发出来；
//   3. 没有 SSE 观众 30 秒 —— 副判据，兜住心跳也没跑起来的极端情况；
//   4. 单局硬上限 20 分钟 —— 正常一局 2~4 分钟，跑这么久一定有别的毛病。
// 另外 /api/play 遇到"没人看着的旧局"会当场接管（见 TAKEOVER_AFTER_MS），
// 不等巡检 —— 孩子关掉再点开始时，永远不该看到"还没演完"。
const NO_VIEWER_MS = Number(env("WOLF_NO_VIEWER_MS", "30000"));
const LEAVE_GRACE_MS = Number(env("WOLF_LEAVE_GRACE_MS", "0"));
const PING_MISS_MS = Number(env("WOLF_PING_MISS_MS", "45000"));
const TAKEOVER_AFTER_MS = Number(env("WOLF_TAKEOVER_AFTER_MS", "4000"));
const HARD_LIMIT_MS = Number(env("WOLF_GAME_HARD_LIMIT_MS", "1200000"));
const REAP_INTERVAL_MS = Number(env("WOLF_REAP_INTERVAL_MS", "2000"));

const keyReady = hasKey() && !looksPlaceholder(env("DEEPSEEK_API_KEY"));
const mode = keyReady ? "model" : "mock";

/** 固定旁白：孩子版页面上那几句上帝台词，也走服务端音色 */
const NARRATION = {
  night: "天黑请闭眼，星月森林进入梦乡啦。",
  wolf: "调皮小狼请睁眼，商量一下今晚想和谁恶作剧。",
  seer: "预言家请睁眼，选一位小伙伴看看他的真实身份吧。",
  witch: "女巫请睁眼，今晚有人被小狼恶作剧了，要使用神奇药水吗？",
  dawnSafe: "天亮了！昨晚是个平安夜，大家全都安然无恙。",
  dawnOut: "天亮了！昨晚有小伙伴中了小狼的瞌睡魔法，暂时去休息啦。",
  day: "现在进入白天讨论时间，大家轮流说说自己的发现吧。",
  turn: "轮到你发言啦！点下面的一张卡片说一句话吧。",
  vote: "讨论结束，请点击你最怀疑的小伙伴，投出关键一票！",
  voteHint: "想好了就点一下小伙伴的头像，你的这一票很重要哦。",
  winGood: "太棒啦！所有调皮小狼都被找出来了，森林好人阵营获得胜利！",
  winWolf: "调皮小狼赢得啦！没关系，我们再来一局，下次一定能抓到它们！",
  timeout: "我先帮你做了一个选择，下次要快一点哦。",
  yourOut: "你去休息啦，不过你变成了小幽灵，等轮到你的时候还能说一句话。",
};
const NARRATION_TEXTS = new Set(Object.values(NARRATION));

/** 内存态：一局一条记录，事件流随手广播给 SSE 订阅者 */
const games = new Map();
const hourStamps = []; // 全局开局时间戳
const ipStamps = new Map(); // ip → 时间戳数组
let runningId = null;
let lastHumanRole = null; // 孩子上一局的身份，用来避免连续两局同一个身份

const nowIso = () => new Date().toISOString();
const rid = () => Math.random().toString(36).slice(2, 10);
const INSTANCE = { id: rid(), pid: process.pid, bootAt: nowIso() };
// 版本号：改前端/服务端时顺手改一下，用来判断"孩子那台设备拿到的是不是新页面"
const BUILD = env("WOLF_BUILD", "2026-12-10.16");

function prune() {
  const cutoff = Date.now() - GAME_TTL_MS;
  for (const [id, g] of games) {
    if (g.createdAt < cutoff) {
      if (g.pending && g.pending.resolve) g.pending.resolve(null);
      games.delete(id);
    }
  }
  while (hourStamps.length && hourStamps[0] < Date.now() - 3600_000) hourStamps.shift();
  for (const [ip, arr] of ipStamps) {
    const keep = arr.filter((t) => t > Date.now() - 3600_000);
    if (keep.length) ipStamps.set(ip, keep);
    else ipStamps.delete(ip);
  }
}

/** 判死：这局还值得继续演吗 */
function whyStale(g, now = Date.now()) {
  if (!g) return "missing";
  if (now - g.createdAt > HARD_LIMIT_MS) return "hard-limit";
  // 关页信标优先：这是唯一"孩子真的走了"的明确信号，宽限期默认 0 → 立刻停
  if (g.leaveAt && now - g.leaveAt >= LEAVE_GRACE_MS) return "client-left";
  // 心跳断了：页面被挂起、断网、或者进程直接被系统杀掉（信标来不及发）。
  // 只在"收到过心跳"之后才用这条 —— 页面若连第一次心跳都没跑起来（脚本崩了），
  // 交给下面的 no-viewer 兜底，别用一条从未被验证过的时钟去判生死。
  if (g.kind === "human" && g.lastPingAt && now - g.lastPingAt > PING_MISS_MS) return "no-ping";
  if (!g.listeners.size && g.silentSince && now - g.silentSince > NO_VIEWER_MS) return "no-viewer";
  return null;
}

/**
 * 能不能被新的一局当场接管？
 * 判据是"没人在看"，而不是"过了多久"：孩子关掉页面再点开始，中间可能只隔两秒。
 * 但刚开局的 4 秒内不接管 —— 客户端连 SSE 需要几百毫秒，双击开始不能把自己掐死。
 */
function canTakeOver(g, now = Date.now()) {
  if (!g || g.aborted) return false;
  if (g.listeners.size) return false; // 还有活的观众，多半是另一个页面在玩
  return now - g.createdAt > TAKEOVER_AFTER_MS;
}

/**
 * 把一局判死并立刻松开"同时只跑一局"的锁。
 * 锁先释放、游戏循环稍后自己退出（它会在下一个 checkAbort 抛 ABORTED）——
 * 绝不能等它自然演完，那样下一个人还得干等好几分钟。
 */
function abortGame(g, why) {
  if (!g || g.aborted) return;
  g.aborted = true;
  g.status = "abandoned";
  g.phase = "abandoned";
  g.abortReason = why;
  if (runningId === g.id) runningId = null;
  // 把挂着的那一问叫醒，让主循环走到下一个 checkAbort
  if (g.pending && g.pending.resolve) {
    const { resolve, timer } = g.pending;
    g.pending = null;
    clearTimeout(timer);
    resolve(null);
  }
  console.log(`[回收] 第 ${g.id} 局判死（${why}），已释放开局锁`);
  try {
    broadcast(g, { type: "abandoned", reason: why });
  } catch {}
}

/** 每 5 秒巡检一次：僵尸局不放锁，下一个孩子就永远开不了局 */
function reap() {
  const g = runningId ? games.get(runningId) : null;
  if (runningId && !g) {
    runningId = null;
    return;
  }
  if (!g) return;
  const why = whyStale(g);
  if (why) abortGame(g, why);
}
setInterval(reap, REAP_INTERVAL_MS).unref?.();

function clientIp(req) {
  const f = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return f || req.socket.remoteAddress || "unknown";
}

function send(res, code, body, headers = {}) {
  const data = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 64 * 1024) raw = raw.slice(0, 64 * 1024);
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function snapshot(g) {
  return {
    id: g.id,
    status: g.status,
    mode: g.mode,
    kind: g.kind,
    seat: g.seat,
    startedAt: g.startedAt,
    phase: g.phase,
    events: g.events,
    pending: g.pending ? g.pending.payload : null,
    result: g.result,
  };
}

function broadcast(g, payload) {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of g.listeners) {
    try {
      res.write(line);
    } catch {
      g.listeners.delete(res);
    }
  }
}

/** 轮到孩子时，先念一句"该你做什么"，不识字也能听懂 */
function askNarration(payload) {
  switch (payload.type) {
    case "wolfKill":
      return "小狼请决定，今晚要让谁去休息？点一下你想选的小伙伴吧。";
    case "seerCheck":
      return "选一位小伙伴，看看他到底是好人还是小狼吧。";
    case "witch":
      if (payload.victim)
        return `被小狼恶作剧的是 ${payload.victim}号 ${payload.victimName}。你要用解药救他吗？`;
      return "今晚没有人被恶作剧，你要用瞌睡药水吗？";
    case "speak":
      // 小幽灵位：孩子出局后还能说一句话，这是他被淘汰后唯一还能影响局面的东西
      return payload.ghost
        ? "你现在是小幽灵啦，还能轻轻说一句话，大家都听得见，只是不能投票。"
        : "轮到你发言啦！点下面的一张卡片，选一句话说说吧。";
    case "vote":
      return "讨论结束，请点一下你最怀疑的小伙伴，投出关键的一票！";
    default:
      return null;
  }
}

/** 把孩子该做的决定挂起，等 /act 送答案；超时返回 null 让 AI 兜底 */
function makeAsker(g) {
  return (payload) =>
    new Promise((resolve) => {
      const nar = askNarration(payload);
      if (nar) {
        g.spoken.add(nar);
        prefetch(nar, "narrator");
      }
      const full = nar ? { ...payload, say: nar, voice: "narrator" } : payload;
      if (g.pending && g.pending.resolve) g.pending.resolve(null);

      // 小幽灵这一步不是关键决策，等不起三分钟 —— 孩子可能已经不盯屏幕了，
      // 全场六个人等着一个已经出局的人说话，是最没价值的等待。
      const waitMs = payload.ghost ? GHOST_TIMEOUT_MS : ASK_TIMEOUT_MS;

      // 关键：ask 必须进事件流。它可能比 SSE 连上还早（开局第一夜只要一秒），
      // 只 broadcast 不存档的话，客户端连上时这一步已经过去了，孩子会白白等到超时。
      // 注意字段顺序：full 里带着动作类型（wolfKill/seerCheck/speak/vote），
      // 必须放在展开之后覆盖成 "ask"，动作类型改放 kind，否则客户端判断不到这一步。
      const askEv = { ...full, type: "ask", kind: payload.type, deadline: Date.now() + waitMs };

      const timer = setTimeout(() => {
        if (g.pending && g.pending.timer === timer) {
          g.pending = null;
          askEv.done = true;
          broadcast(g, { type: "ask_timeout", kind: payload.type });
          resolve(null);
        }
      }, waitMs);
      g.pending = {
        payload: full,
        timer,
        askEv,
        resolve: (v) => {
          clearTimeout(timer);
          askEv.done = true;
          if (g.pending && g.pending.timer === timer) g.pending = null;
          resolve(v);
        },
      };
      g.events.push(askEv);
      broadcast(g, askEv);
    });
}

/**
 * 把事件翻译成「要念给孩子听的那句话」。
 * 统一在服务端产出，前端只负责播 —— 这样语音白名单和文案永远对得上，
 * 也不会出现"页面显示一句、喇叭里念另一句"。
 */
function narrationFor(ev) {
  switch (ev.type) {
    case "deal": {
      if (ev.humanSeat == null) return null;
      const me = (ev.players || []).find((p) => p.id === ev.humanSeat);
      if (!me || !me.role) return null;
      const intro =
        {
          预言家: "你是预言家！今晚你可以选一位小伙伴，看看他到底是好人还是小狼。",
          女巫: "你是女巫！你有一瓶解药，还有一瓶瞌睡药水，要省着用哦。",
          狼人: "你是调皮小狼！今晚你和同伴一起，选一位小伙伴去恶作剧。",
          平民: "你是平民，没有特殊能力，但你的眼睛和耳朵就是最好的武器。",
        }[me.role] || "";
      return intro ? { text: intro, voice: "narrator" } : null;
    }
    case "phase":
      return ev.phase === "night"
        ? { text: NARRATION.night, voice: "narrator" }
        : { text: NARRATION.day, voice: "narrator" };
    case "dawn": {
      if (!ev.deaths || !ev.deaths.length) return { text: NARRATION.dawnSafe, voice: "narrator" };
      const names = ev.deaths.map((d) => `${d.id}号 ${d.name}`).join("、");
      return {
        text: `天亮啦。昨晚 ${names} 中了瞌睡魔法，先去休息啦。${
          ev.humanOut ? "你去休息了，不过你变成了小幽灵，还能说一句话，只是不能投票了。" : ""
        }`,
        voice: "narrator",
      };
    }
    case "seer":
      if (!ev.human) return null;
      return {
        text: `你查验的是 ${ev.targetId}号 ${ev.targetName}，他是${ev.isWolf ? "调皮小狼" : "善良的好人"}！`,
        voice: "narrator",
      };
    case "witch":
      if (!ev.human) return null;
      if (ev.action === "save") return { text: "好的，你用解药救了他。", voice: "narrator" };
      if (ev.action === "poison") return { text: "好的，今晚他会睡着。", voice: "narrator" };
      return { text: "好的，今晚先不用药水。", voice: "narrator" };
    case "vote": {
      // 投票必须说结果：孩子投完票如果什么都没听见，会以为按钮没生效
      const cnt = new Map();
      (ev.votes || []).forEach((v) => {
        if (v.target) cnt.set(v.target, (cnt.get(v.target) || 0) + 1);
      });
      const rank = [...cnt.entries()].sort((a, b) => b[1] - a[1]);
      if (!rank.length) return { text: "没有人投票，今天大家都不用去休息。", voice: "narrator" };
      const line = rank.map(([id, n]) => `${id} 号 ${n} 票`).join("，");
      const tie = ev.runoff ? `……${ev.tie.join("、")} 号得票一样多，大家又重投了一次。` : "";
      if (ev.out == null) {
        return { text: `投票结束：${line}。${tie}这次还是没有人去休息。`, voice: "narrator" };
      }
      return { text: `投票结束：${line}。${tie}`, voice: "narrator" };
    }
    case "out":
      return {
        text: ev.human
          ? `${ev.id}号 ${ev.name} 你去休息啦，不过你变成了小幽灵，还能说一句话，只是不能投票了。`
          : `${ev.id}号 ${ev.name} 被大家投票去休息了，他的身份是${ev.roleLabel}！`,
        voice: "narrator",
      };
    case "result":
      return {
        text: ev.winner === "good" ? NARRATION.winGood : ev.winner === "wolf" ? NARRATION.winWolf : "这一局谁也没赢，平局啦。",
        voice: "narrator",
      };
    default:
      return null;
  }
}

async function startGame(req, res, { human = false, seat = 1 } = {}) {
  prune();

  const ip = clientIp(req);
  const ipCount = (ipStamps.get(ip) || []).length;

  if (runningId) {
    const g = games.get(runningId);
    // 先看这局是不是已经判死了（客户端早就不在）；是就先回收再照常开新局，
    // 不能让孩子对着"台上一局还没演完"干等一个已经没人在看的对局。
    // 就算没判死、只是"没人看"，也当场接管：关掉再点开始应该立刻能玩。
    if (g && whyStale(g)) abortGame(g, whyStale(g));
    else if (canTakeOver(g)) abortGame(g, "takeover");
  }
  if (runningId) {
    const g = games.get(runningId);
    send(res, 429, {
      error: "busy",
      message: "另一个页面还开着这一局，先把那个页面关掉，再点开始。",
      runningId,
      phase: g ? g.phase : "unknown",
    });
    return;
  }
  if (hourStamps.length >= MAX_PER_HOUR) {
    send(res, 429, { error: "quota_hour", message: `这一小时已经演了 ${MAX_PER_HOUR} 局，歇一会儿再来（护住额度）。` });
    return;
  }
  if (ipCount >= MAX_PER_IP_HOUR) {
    send(res, 429, { error: "quota_ip", message: `同一台设备每小时最多 ${MAX_PER_IP_HOUR} 局，过会儿再来。` });
    return;
  }

  const id = rid();
  const g = {
    id,
    kind: human ? "human" : "watch",
    seat: human ? Number(seat) : null,
    status: "running",
    mode,
    phase: "deal",
    createdAt: Date.now(),
    startedAt: nowIso(),
    events: [],
    listeners: new Set(),
    silentSince: Date.now(), // 开局即计时：30 秒内没有 SSE 连上来，说明客户端根本没接住这局
    leaveAt: null, // 页面发过 leave 信标（关页/刷新）的时刻
    lastPingAt: null, // 页面心跳；断了就是页面被挂起/被杀（信标发不出来的那种关页）
    aborted: false,
    pending: null,
    spoken: new Set(),
    result: null,
  };
  games.set(id, g);
  runningId = id;
  hourStamps.push(Date.now());
  ipStamps.set(ip, [...(ipStamps.get(ip) || []), Date.now()]);

  const before = { ...stats };
  send(res, 201, { id, mode, model: CONFIG.model, kind: g.kind, seat: g.seat });

  // 后台跑，事件实时广播；HTTP 请求本身立刻返回，平板上用 SSE 追进度
  (async () => {
    try {
      const out = await playGame({
        quiet: true,
        humanSeat: g.seat,
        avoidRole: g.kind === "human" ? lastHumanRole : null,
        askHuman: human ? makeAsker(g) : null,
        isAborted: () => g.aborted,
        onEvent: (ev) => {
          if (ev.type === "phase") g.phase = `${ev.phase}-${ev.day}`;
          // 记住孩子这一局拿到了什么：下一局发牌时先避开它（连开三局小狼会很闷）
          if (ev.type === "deal" && g.kind === "human") {
            const me = (ev.players || []).find((p) => p.id === g.seat);
            if (me && me.role) lastHumanRole = me.role;
          }
          // 台词一产生就先合成，等前端来取时已经在缓存里，听感上几乎无等待
          if (ev.type === "speech" && ev.speech) {
            ev.say = ev.speech;
            ev.voice = `p${ev.id}`;
            g.spoken.add(ev.speech);
            prefetch(ev.speech, ev.voice);
          } else {
            const nar = narrationFor(ev);
            if (nar) {
              ev.say = nar.text;
              ev.voice = nar.voice;
              g.spoken.add(nar.text);
              prefetch(nar.text, nar.voice);
            }
          }
          g.events.push(ev);
          broadcast(g, ev);
        },
      });
      const delta = {
        calls: stats.calls - before.calls,
        ok: stats.ok - before.ok,
        failed: stats.failed - before.failed,
        prompt: stats.prompt - before.prompt,
        completion: stats.completion - before.completion,
      };
      g.result = {
        winner: out.winner,
        winnerText: out.winnerText,
        players: out.players.map((p) => ({
          id: p.id,
          name: p.name,
          alive: p.alive,
          role: g.kind === "watch" || p.id === g.seat ? p.role : undefined,
        })),
        audit: out.audit,
        usage: delta,
        costCNY: Number(costCNY().cny.toFixed(4)),
        elapsedMs: Date.now() - g.createdAt,
      };
      g.status = "done";
      g.phase = "done";
      broadcast(g, { type: "result", ...g.result });
    } catch (e) {
      if (e && e.code === "ABORTED") {
        g.status = "abandoned";
        g.phase = "abandoned";
      } else {
        g.status = "error";
        g.error = e.message;
        broadcast(g, { type: "error", message: e.message });
      }
    } finally {
      if (g.pending && g.pending.resolve) g.pending.resolve(null);
      // 只清自己那把锁。判死时锁已经被释放、新一局可能已经占了位，
      // 这里若无条件置空，就会把新局的锁一起抹掉（两局并行跑）。
      if (runningId === g.id) runningId = null;
    }
  })();
}

function serveStatic(req, res, urlPath) {
  const rel =
    urlPath === "/" ? "child.html" : urlPath === "/watch" || urlPath === "/watch/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, "forbidden");
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, "not found");
    const ext = path.extname(file);
    const type =
      ext === ".html"
        ? "text/html; charset=utf-8"
        : ext === ".css"
        ? "text/css; charset=utf-8"
        : ext === ".js"
        ? "text/javascript; charset=utf-8"
        : ext === ".mp3"
        ? "audio/mpeg"
        : ext === ".jpg" || ext === ".jpeg"
        ? "image/jpeg"
        : ext === ".png"
        ? "image/png"
        : "application/octet-stream";
    // 页面必须每次回源：no-cache 还允许"存下来但每次问一句"，可浏览器手里没有
    // ETag/Last-Modified，就可能直接用旧的 —— 孩子那边会对着改过的界面奇怪地找不到新按钮。
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
      Expires: "0",
      "X-Wolf-Build": BUILD,
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const p = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type" });
    res.end();
    return;
  }

  if (p === "/api/health") {
    prune();
    send(res, 200, {
      ok: true,
      mode,
      model: CONFIG.model,
      hasKey: keyReady,
      keyMasked: keyReady ? maskKey(env("DEEPSEEK_API_KEY")) : "",
      keySource: envInfo.loaded ? path.basename(envInfo.loaded) : "环境变量",
      running: runningId,
      // 进程指纹：连查两次 health 如果 instance 不同，说明背后有多个实例，
      // 而内存里的"同时只跑一局"锁跨实例根本不成立 —— 这是排查"台上一局还没演完"最快的线索
      instance: INSTANCE,
      build: BUILD,
      limits: { perHour: MAX_PER_HOUR, perIpHour: MAX_PER_IP_HOUR, usedLastHour: hourStamps.length },
      stats: { calls: stats.calls, ok: stats.ok, failed: stats.failed },
      tts: ttsHealth(),
    });
    return;
  }

  // 观战：6 个角色全 AI
  if (p === "/api/game" && req.method === "POST") {
    startGame(req, res, { human: false });
    return;
  }

  // 孩子局：1 号位留给孩子
  if (p === "/api/play" && req.method === "POST") {
    const body = await readBody(req);
    startGame(req, res, { human: true, seat: body.seat || 1 });
    return;
  }

  // 语音：只允许合成这一局里真实出现过的台词，避免变成免费 TTS 代理
  if (p === "/api/tts") {
    const text = String(url.searchParams.get("text") || "").slice(0, 300);
    const voice = String(url.searchParams.get("voice") || "narrator");
    const gid = String(url.searchParams.get("gid") || "");
    const g = gid ? games.get(gid) : null;
    const allowed = NARRATION_TEXTS.has(text) || (g && g.spoken.has(text));
    if (!text) return send(res, 400, { error: "empty" });
    if (!allowed) return send(res, 403, { error: "not_allowed" });
    try {
      const buf = await synth(text, voiceForSeat(voice.replace(/^p/, "")) ?? undefined);
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": buf.length,
        "Cache-Control": "public, max-age=86400",
      });
      res.end(buf);
    } catch (e) {
      send(res, 502, { error: "tts_failed", message: e.message });
    }
    return;
  }

  const act = p.match(/^\/api\/game\/([\w]+)\/act$/);
  if (act && req.method === "POST") {
    const g = games.get(act[1]);
    if (!g) return send(res, 404, { error: "not_found" });
    if (!g.pending) return send(res, 409, { error: "no_pending", message: "现在没有需要你做的选择。" });
    const body = await readBody(req);
    const wanted = g.pending.payload;
    const type = String(body.type || "");
    if (type && wanted.type && type !== wanted.type) {
      return send(res, 409, { error: "type_mismatch", expect: wanted.type });
    }
    const resolve = g.pending.resolve;
    g.pending = null;
    broadcast(g, { type: "act_ack", kind: wanted.type });
    resolve(body);
    send(res, 200, { ok: true });
    return;
  }

  // 页面活着就每 8 秒敲一次；断了 30 秒说明页面已被挂起/杀掉。
  // 为什么需要它：iPad 息屏或切后台时，SSE 的长连接有可能"看着还在"（TCP 没报错），
  // 服务端只靠连接数判断不出人已经走了，于是那局继续烧着 token 演下去。
  const ping = p.match(/^\/api\/game\/([\w]+)\/ping$/);
  if (ping && req.method === "POST") {
    const g = games.get(ping[1]);
    if (g && !g.aborted) {
      g.lastPingAt = Date.now();
      g.silentSince = null;
    }
    return send(res, 200, { ok: true });
  }

  // 页面关掉/刷新时发来的信标（navigator.sendBeacon）。这是"关掉即停止"的主路径：
  // 收到就立刻判死，不等心跳超时、也不等 30 秒"没观众"。
  // 孩子关页之后，那一局只会在后台空烧 token，锁还占着 —— 必须当场停。
  const leave = p.match(/^\/api\/game\/([\w]+)\/leave$/);
  if (leave && req.method === "POST") {
    const g = games.get(leave[1]);
    if (g && g.status === "running") {
      g.leaveAt = g.leaveAt || Date.now();
      if (!g.listeners.size) {
        g.silentSince = g.silentSince || Date.now();
        abortGame(g, "client-left");
      }
      // 还有别的观众（同一局开了第二个页面）就不杀，交给宽限期 + 心跳判
    }
    return send(res, 200, { ok: true });
  }

  const m = p.match(/^\/api\/game\/([\w]+)(\/stream)?$/);
  if (m) {
    const g = games.get(m[1]);
    if (!g) return send(res, 404, { error: "not_found", message: "这局已经过期或不存在。" });

    if (!m[2]) {
      send(res, 200, snapshot(g));
      return;
    }

    // SSE：先把已发生的事件补发一遍，再接直播
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`retry: 3000\n\n`);
    res.write(`data: ${JSON.stringify({ type: "hello", id: g.id, mode: g.mode, status: g.status, kind: g.kind, seat: g.seat })}\n\n`);
    // 补发历史；已处理完的 ask 跳过，避免重连时把旧弹窗又弹一遍
    for (const ev of g.events) {
      if (ev.type === "ask" && ev.done) continue;
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    }
    if (g.status === "done" && g.result) res.write(`data: ${JSON.stringify({ type: "result", ...g.result })}\n\n`);
    g.listeners.add(res);
    g.silentSince = null; // 有人回来看了，回收计时清零

    const beat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(beat);
      }
    }, 15000);

    req.on("close", () => {
      clearInterval(beat);
      g.listeners.delete(res);
      // 最后一个观众走了，开始计时；30 秒内没人回来就判死
      if (!g.listeners.size) g.silentSince = Date.now();
    });
    return;
  }

  if (p.startsWith("/api/")) return send(res, 404, { error: "not_found" });
  serveStatic(req, res, p);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[星月狼人杀 · 云端引擎] listening on 0.0.0.0:${PORT}`);
  console.log(`  模式：${mode === "model" ? `真模型 ${CONFIG.model}` : "规则替身（没有可用 key）"}`);
  if (keyReady) console.log(`  Key ：${maskKey(env("DEEPSEEK_API_KEY"))} · 来源：${envInfo.loaded ? path.basename(envInfo.loaded) : "环境变量"}`);
  console.log(`  限流：全局 ${MAX_PER_HOUR} 局/小时 · 单设备 ${MAX_PER_IP_HOUR} 局/小时 · 同时只跑 1 局`);
  console.log(`  等待：孩子每步最多 ${Math.round(ASK_TIMEOUT_MS / 1000)} 秒，超时由 AI 兜底`);
  console.log(
    `  回收：关页即刻 / 心跳断 ${Math.round(PING_MISS_MS / 1000)} 秒 / 没观众 ${Math.round(NO_VIEWER_MS / 1000)} 秒 / 单局上限 ${Math.round(
      HARD_LIMIT_MS / 60000
    )} 分钟（关页即停，随时可重开）`
  );
  console.log(`  实例：${INSTANCE.id} · pid ${INSTANCE.pid}`);
});
