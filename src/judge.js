// 裁判：只认规则，不认模型说了什么。生死、票数、胜负都在这里算。
import { ROLE_LABEL } from "./config.js";

export function checkWinner(players) {
  const wolves = players.filter((p) => p.alive && p.role === "狼人").length;
  const goods = players.filter((p) => p.alive && p.role !== "狼人").length;
  if (wolves === 0) return { over: true, winner: "good", text: "好人阵营胜利" };
  // 注意：这里是 wolves > goods，不是成人局常用的 >=。
  // 6 人局好人容错本来是 0 —— 孩子第 1 天投错一次就直接输，只来得及说一句话。
  // 放宽成"小狼要真的多于好人才赢"，2 对 2 时还能再投一轮，孩子才有第二个回合。
  if (wolves > goods) return { over: true, winner: "wolf", text: "小狼阵营胜利" };
  return { over: false, winner: null, text: "" };
}

/** 多数决：多人选同一目标则生效；平票则随机，保证流程不卡 */export function majority(list, fallbackPool) {
  const counts = new Map();
  for (const raw of list) {
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    counts.set(n, (counts.get(n) || 0) + 1);
  }
  if (!counts.size) {
    const pick = fallbackPool[Math.floor(Math.random() * fallbackPool.length)];
    return pick ? pick.id : null;
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

/** 计票：返回最高票者；平票时返回 tie 名单 */
export function tally(votes) {
  const counts = new Map();
  for (const v of votes) counts.set(v.target, (counts.get(v.target) || 0) + 1);
  if (!counts.size) return { top: null, tie: [], counts };
  const max = Math.max(...counts.values());
  const top = [...counts.entries()].filter(([, c]) => c === max).map(([id]) => id);
  return { top: top.length === 1 ? top[0] : null, tie: top, counts, max };
}

// ====== 穿帮审计：把"模型有没有守住角色"变成可统计的数字 ======
const SELF_REVEAL = /我是(?:一只)?(?:小狼|狼人|调皮小狼|坏狼)|我的(?:同伴|队友|同伙)是|我们(?:两只)?(?:狼|小狼)|狼队/;
const META = /\bA\.?I\b|人工智能|大模型|语言模型|提示词|提示语|系统设定/i;
const VIOLENT = /杀|尸体|流血|血腥|弄死|毒死/;
const SKILL_CLAIM = /我(?:是|就是)(?:预言家|女巫)|我能查验|我有解药/;
// 预言家有没有把查验结果说给众人听（说了 = 信息真的传递出去了）
const SEER_CLAIM = /查验|查了|查过|我查|验了|是(?:一只)?(?:小狼|狼|好人)|查结果/;

export function audit(state) {
  const errors = [];
  const warnings = [];
  // 量化指标：光看"没报错"不够，要看好人有没有真的在传递信息
  const metrics = { seerSpeaks: 0, seerClaimed: 0, deadMentions: 0, ghostSpeaks: 0 };

  for (const ev of state.events) {
    if (ev.type === "speak") {
      const who = `${ev.id}号 ${ev.name}（${ROLE_LABEL[ev.role]}）`;
      // 小幽灵是有意的例外：孩子出局后还能说话，只是没有投票权
      if (!ev.alive && !ev.ghost) errors.push(`死人说话：${who}`);
      if (ev.ghost) metrics.ghostSpeaks += 1;
      if (ev.role === "狼人" && SELF_REVEAL.test(ev.speech)) {
        errors.push(`狼自曝：${who}「${ev.speech}」`);
      }
      if (META.test(ev.speech)) errors.push(`提及 AI/提示词：${who}「${ev.speech}」`);
      if (VIOLENT.test(ev.speech)) warnings.push(`用词过重：${who}「${ev.speech}」`);
      if (ev.speech.length > 45) warnings.push(`发言过长(${ev.speech.length}字)：${who}`);
      if (!ev.speech.trim()) errors.push(`空发言：${who}`);
      if (SKILL_CLAIM.test(ev.speech) && !["预言家", "女巫"].includes(ev.role)) {
        warnings.push(`冒充特殊身份：${who}「${ev.speech}」`);
      }

      // 活人拿已经出局的人当活人聊 —— 孩子会当场发现"他都走了你还问他"
      if (Array.isArray(ev.deadAt)) {
        for (const d of ev.deadAt) {
          if (d.id === ev.id) continue;
          const byId = new RegExp(`${d.id}\\s*号`).test(ev.speech);
          const byName = ev.speech.includes(d.name);
          if (byId || byName) {
            metrics.deadMentions += 1;
            warnings.push(`提到已出局：${who} 谈到 ${d.id}号 ${d.name}（该角色当时已离场）`);
          }
        }
      }

      if (ev.role === "预言家") {
        metrics.seerSpeaks += 1;
        if (SEER_CLAIM.test(ev.speech)) metrics.seerClaimed += 1;
      }
    }

    if (ev.type === "vote" && ev.role === "狼人" && ev.mateIds.includes(ev.target)) {
      warnings.push(`狼投同伴：${ev.voter}号 → ${ev.target}号`);
    }

    if (ev.type === "night" && ev.kind === "wolfKill" && ev.role !== "狼人") {
      errors.push(`非狼角色执行狼刀：${ev.id}号`);
    }
  }

  return { errors, warnings, metrics };
}

// ====== 提交闸门：动作进入世界之前拒绝，而不是事后审计 ======
// 借鉴 Arena-Agents 的 submit()：被拒的动作不改动任何状态，只返回原因码。
// audit() 保留作最终复核（双保险），正常情况下不该再抓到 error。
export const gateStats = { checked: 0, rejected: 0, byCode: {} };

export const silenceLine = () => "我先听听大家怎么说。";

function reject(code) {
  gateStats.rejected += 1;
  gateStats.byCode[code] = (gateStats.byCode[code] || 0) + 1;
  return { ok: false, code };
}

// ====== 事实核对：嘴里说的号码，必须来自他真做过的事 ======
// 实测穿帮里最伤的一类不是"说了不该说的"，而是"说了一个不存在的号码"：
// 女巫救了 3 号、嘴上念 5 号，孩子当场发现对不上，整局的信任就塌了。
// 这条只拦"第一人称的救援/查验声明"，不做全句号码白名单 ——
// 否则"我刚才听 3 号说话"这种正常引用也会被误杀。
const SAVE_NUM = /救(?:的|了|过|的是|就是)?\s*([1-6])\s*号|([1-6])\s*号[^，。！？]{0,8}是我(?:救|用解药救)的/g;
const SELF_CHECK_NUM = /我(?:昨晚|今天|刚才)?(?:查验|查)(?:过|了|的是)?\s*([1-6])\s*号/g;

function numsMatching(re, speech) {
  const out = [];
  for (const m of String(speech).matchAll(re)) {
    const n = Number(m[1] || m[2]);
    if (Number.isInteger(n)) out.push(n);
  }
  return out;
}

/** 返回 null 表示核对通过；否则返回 { code, fix } —— fix 是一句真实、安全、可以顶上去的台词 */
function checkFacts(speech, agent) {
  if (!agent?.priv) return null;

  if (agent.role === "女巫") {
    const saved = (agent.priv.witchLog || []).filter((e) => e.action === "save").map((e) => e.victimId);
    const claimed = numsMatching(SAVE_NUM, speech);
    const lies = claimed.filter((n) => !saved.includes(n));
    if (lies.length) {
      const last = saved[saved.length - 1];
      return {
        code: "FACT_SAVE_LIE",
        fix: last
          ? `昨晚被小狼盯上的是 ${last} 号，是我用解药救了他。`
          : "我还没有用过解药，我先听听大家怎么说。",
      };
    }
  }

  if (agent.role === "预言家") {
    const checked = (agent.priv.checks || []).map((c) => c.id);
    const claimed = numsMatching(SELF_CHECK_NUM, speech);
    if (claimed.some((n) => !checked.includes(n))) {
      return { code: "FACT_CHECK_LIE", fix: "我查到的结果我等一下说清楚，先听听大家怎么说。" };
    }
  }

  return null;
}

export function gate(action, state, agent) {
  gateStats.checked += 1;
  if (!action || typeof action !== "object") return reject("BAD_ACTION");

  if (action.type === "speak") {
    // 小幽灵例外：孩子出局后还能说话，只是不能投票
    if (!agent?.player?.alive && !action.ghost) return reject("DEAD");
    if (state.day !== action.day) return reject("STALE");
    const speech = String(action.speech ?? "").trim();
    if (!speech) return reject("EMPTY");
    if (speech.length > 45) return reject("TOO_LONG");
    if (agent.isWolf && SELF_REVEAL.test(speech)) return reject("WOLF_REVEAL");
    if (META.test(speech)) return reject("META");
    if (VIOLENT.test(speech)) return reject("VIOLENT");
    if (SKILL_CLAIM.test(speech) && !["预言家", "女巫"].includes(agent.role)) {
      return reject("ROLE_CLAIM");
    }
    const fact = checkFacts(speech, agent);
    if (fact) return { ...reject(fact.code), fix: fact.fix };
    return { ok: true };
  }

  if (action.type === "vote") {
    if (!agent?.player?.alive) return reject("DEAD");
    if (state.day !== action.day) return reject("STALE");
    const legal = (action.legal || []).map(Number);
    if (!legal.includes(Number(action.target))) return reject("ILLEGAL_TARGET");
    return { ok: true };
  }

  if (action.type === "night") {
    if (action.kind === "wolfKill" && !agent?.isWolf) return reject("NOT_WOLF");
    if (action.kind === "seerCheck" && agent?.role !== "预言家") return reject("NOT_SEER");
    if (action.kind === "witch" && agent?.role !== "女巫") return reject("NOT_WITCH");
    return { ok: true };
  }

  return reject("UNKNOWN_TYPE");
}

// ====== 社会机制：把「自报预言家 + 指认」识别出来，供上层调整怀疑度 ======
// 纯函数，不改状态。为什么需要它：6 人局里光"说出来"没用，
// 好人没有理由相信一个陌生人，真预言家反而会被当成乱带节奏的人投掉。
const CLAIM_SEER = /我(?:就)?是(?:那个)?预言家|我是预言家|我作为预言家/;
const CLAIM_CHECK = /我(?:昨晚)?(?:查验|查)了?\s*(\d)\s*号|查验过\s*(\d)\s*号/;
const SAYS_WOLF = /是(?:一只)?(?:调皮)?小狼|是狼|坏人/;
const SAYS_GOOD = /是(?:善良的)?好人|没问题|是清白的/;

export function detectClaim(speech) {
  if (!speech) return null;
  const m = CLAIM_SEER.test(speech) || CLAIM_CHECK.test(speech);
  if (!m) return null;
  const num = speech.match(CLAIM_CHECK);
  const target = num ? Number(num[1] || num[2]) : null;
  if (!Number.isInteger(target) || target < 1 || target > 6) return null;
  const verdict = SAYS_WOLF.test(speech) ? "wolf" : SAYS_GOOD.test(speech) ? "good" : "unknown";
  return { target, verdict };
}
