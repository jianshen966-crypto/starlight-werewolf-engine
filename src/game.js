// 一局游戏的主循环：夜 → 结算 → 昼（发言 + 投票）→ 胜负
//
// 有两种跑法，共用同一份逻辑：
//   观战模式（humanSeat = null）：6 个角色全是 AI，跑到结束。
//   孩子模式（humanSeat = 1）：轮到那个座位时挂起，等前端把人做的选择送回来；
//                              超时/断线就由 AI 替他兜底，流程绝不卡住。
import { PLAYERS, ROLES, ROLE_LABEL } from "./config.js";
import { Agent } from "./agent.js";
import { checkWinner, majority, tally, audit, detectClaim, gate, silenceLine } from "./judge.js";
import { humanCards, resolveHumanSpeech } from "./prompt.js";
import { stats } from "./llm.js";
import { neutralize } from "./sanitize.js";

/**
 * 社会机制：处理「自报预言家 + 指认」。
 * 为什么必须有：实测中真预言家报验后，好人反而把他投掉了 ——
 * 因为好人没有任何理由相信一个突然冒出来的声音。规则层要给个"默认相信"的台阶：
 * 一人报验 → 其他人上调被指认者怀疑、下调报验者怀疑；
 * 两人对跳 → 两边都变可疑，谁都不占便宜。
 */
function applyClaim(agents, speaker, claim, state) {
  const day = state.day;
  state.claims = state.claims || [];
  const others = agents.filter((a) => a.player.alive && a.player.id !== speaker.player.id);
  const prev = state.claims.filter((c) => c.day === day && c.claimant !== speaker.player.id);

  if (prev.length === 0) {
    state.claims.push({ day, claimant: speaker.player.id, ...claim });
    for (const o of others) {
      // 报验是场上唯一真线索：信任要给足，否则狼人一句"他说话绕"就能盖过去
      o.belief[claim.target] = Math.min(100, o.suspicionOf(claim.target) + (claim.verdict === "wolf" ? 45 : -25));
      o.belief[speaker.player.id] = Math.max(0, o.suspicionOf(speaker.player.id) - 30);
    }
    return;
  }

  // 同一天出现第二个报验的人 → 对跳，双方都上调怀疑，并撤掉之前那次加成
  state.claims.push({ day, claimant: speaker.player.id, ...claim, conflict: true });
  const people = new Set([...prev.map((c) => c.claimant), speaker.player.id]);
  for (const o of others) {
    for (const pid of people) o.belief[pid] = Math.min(100, o.suspicionOf(pid) + 18);
    for (const c of prev) o.belief[c.target] = Math.max(0, o.suspicionOf(c.target) - 32);
  }
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 发牌。孩子模式下主角必须拿到「有身份」的牌。
 *
 * 平民对小主角来说等于没有这一局：夜里没有任何需要他做的事，白天也只能说
 * "我是好人"，他实际上是被排除在游戏之外的。所以先从特殊身份（小狼 / 预言家 /
 * 女巫）里随机抽一张塞给他，再从牌堆里删掉同名的一张 —— 注意不是"把平民换成
 * 女巫"，那样牌型会变成 2 狼 + 2 女巫，胜负计算全歪。删一张同名牌才能保持
 * 原始牌型（2 狼 + 1 预 + 1 巫 + 2 民）不变。
 */
export function dealRoles(count, humanSeat, avoidRole = null) {
  const pool = shuffle(ROLES).slice(0, count);
  const idx = humanSeat == null ? -1 : Number(humanSeat) - 1;
  if (idx < 0 || idx >= count) return pool; // 观战模式 / 座位越界：保持纯随机
  // 按"身份种类"等概率，不按牌的张数：牌堆里有两张小狼，若按张数抽，
  // 孩子一半的对局都在撒谎。三种身份各 1/3 对 5~9 岁更合适。
  let specials = [...new Set(pool.filter((r) => r !== "平民"))];
  // 上一局刚拿过的身份这次先不给他（两个候选轮流）——连开三局都是小狼，
  // 孩子会以为"这游戏就是这么玩的"。只剩一种时照旧发，不牺牲"必有身份"。
  if (avoidRole) {
    const rest = specials.filter((r) => r !== avoidRole);
    if (rest.length) specials = rest;
  }
  if (!specials.length) return pool;
  const pick = specials[Math.floor(Math.random() * specials.length)];
  const rest = [...pool];
  rest.splice(rest.indexOf(pick), 1);
  const filled = shuffle(rest);
  let k = 0;
  return pool.map((_, i) => (i === idx ? pick : filled[k++]));
}

function privFor(player, players, role) {
  if (role === "狼人") {
    return { teammates: players.filter((p) => p.role === "狼人" && p.id !== player.id).map((p) => ({ id: p.id, name: p.name })) };
  }
  if (role === "预言家") return { checks: [] };
  if (role === "女巫") return { potions: { save: true, poison: true } };
  return {};
}

const label = (p) => `${p.id}号 ${p.name}`;
const roleOf = (p) => ROLE_LABEL[p.role];
const seatList = (list) => list.map((p) => ({ id: p.id, name: p.name }));

export async function playGame({
  quiet = false,
  maxDays = 6,
  onEvent = null,
  humanSeat = null,
  askHuman = null,
  // 外部中止信号：孩子的页面关掉了 / 这一局没人看 / 跑太久了。
  // 没有这条，一局失去客户端的游戏会继续用 AI 兜底演下去（每一步还等 180 秒超时），
  // 而那把"同时只跑一局"的锁一直不放 —— 下一个人点开始只会看到"台上一局还没演完"。
  isAborted = null,
  // 上一局孩子拿到的身份：这一局先不重复（发牌用，见 dealRoles）
  avoidRole = null,
} = {}) {
  const log = (...a) => {
    if (!quiet) console.log(...a);
  };
  // 观战/H TTP 模式共用同一个主循环：onEvent 把每一步推给订阅者，CLI 不传就完全不产生开销
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const seat = humanSeat == null ? null : Number(humanSeat);
  const isHuman = (a) => seat != null && a.player.id === seat;

  const checkAbort = () => {
    if (typeof isAborted === "function" && isAborted()) {
      const err = new Error("game aborted");
      err.code = "ABORTED";
      throw err;
    }
  };

  // 问孩子要一个决定；没人应答（超时/断线）就退回 fallback，绝不阻塞全场
  const humanChoice = async (payload, fallback = null) => {
    if (!askHuman) return fallback;
    checkAbort();
    try {
      const r = await askHuman(payload);
      // 醒来立刻再查一次：等待期间被判"没人在看"的话，不必再把这局演下去
      checkAbort();
      return r == null ? fallback : r;
    } catch (e) {
      if (e && e.code === "ABORTED") throw e;
      return fallback;
    }
  };

  // 洗牌发牌（孩子模式的座位一定会拿到特殊身份，见 dealRoles）
  const roles = dealRoles(PLAYERS.length, seat, avoidRole);
  const players = PLAYERS.map((p, i) => ({ ...p, role: roles[i], alive: true }));
  const state = {
    day: 0,
    players,
    publicLog: [],
    lastNightDeaths: [],
    nightTarget: null,
    events: [],
    rounds: [],
    witchSavedDay: null,
  };

  const agents = players.map((p) => new Agent(p, p.role, privFor(p, players, p.role)));

  log("牌面：" + players.map((p) => `${label(p)}=${roleOf(p)}`).join("  "));
  emit({
    type: "deal",
    humanSeat: seat,
    players: players.map((p) => ({
      id: p.id,
      name: p.name,
      // 孩子模式只能让孩子看见自己的身份，别人的身份一律不下发
      role: seat == null || p.id === seat ? p.role : undefined,
      roleLabel: seat == null || p.id === seat ? roleOf(p) : undefined,
      human: seat != null && p.id === seat,
    })),
  });
  log("");

  let winner = null;
  let seerVotedOut = false; // 验收指标：预言家是不是被好人自己投出去的
  for (let d = 1; d <= maxDays && !winner; d += 1) {
    checkAbort();
    state.day = d;
    state.nightTarget = null;
    state.lastNightDeaths = [];

    // ====== 夜晚 ======
    log(`—— 第 ${d} 夜 ——`);
    emit({ type: "phase", phase: "night", day: d });

    const aliveWolves = agents.filter((a) => a.isWolf && a.player.alive);
    if (aliveWolves.length) {
      // 前两夜不碰小主角：6 人局好人容错为 0，孩子第一晚就被带走的话，
      // 他只能看屏幕、连一句话都没说过 —— 对他来说这局等于没开始。
      const guarded = (p) => seat != null && p.id === seat && d <= 2;
      const pool = players.filter((p) => p.alive && p.role !== "狼人" && !guarded(p));
      const humanWolf = aliveWolves.find((a) => isHuman(a)) || null;
      const aiWolves = aliveWolves.filter((a) => a !== humanWolf);
      const picks = await Promise.all(aiWolves.map((a) => a.nightAction(state, "wolfKill")));
      let aiTarget = majority(picks.map((r) => r.target), pool);
      if (pool.length && !pool.some((p) => p.id === aiTarget)) {
        aiTarget = pool[Math.floor(Math.random() * pool.length)].id;
      }

      let target = aiTarget;
      if (humanWolf) {
        // 队友先选，把他的意见当成"同伴悄悄话"交给孩子，孩子可以采纳也可以改
        const picked = await humanChoice({
          type: "wolfKill",
          day: d,
          id: humanWolf.player.id,
          candidates: seatList(pool),
          mateHint: aiTarget,
          mateName: aiWolves.length ? aiWolves[0].player.name : null,
        });
        const lid = Number(picked && picked.target);
        if (Number.isFinite(lid) && pool.some((p) => p.id === lid)) target = lid;
      }

      state.nightTarget = target;
      picks.forEach((r, i) => {
        state.events.push({ type: "night", kind: "wolfKill", id: aiWolves[i].player.id, role: "狼人" });
        log(`  [小狼] ${label(aiWolves[i].player)} → ${target}号${r.fallback ? "（降级）" : ""} ${r.reason || ""}`);
      });
      if (humanWolf) log(`  [小狼] ${label(humanWolf.player)} 亲自决定 → ${target}号`);
      emit({
        type: "wolf",
        day: d,
        target,
        picks: [
          ...picks.map((r, i) => ({ id: aiWolves[i].player.id, target: Number(r.target), fallback: !!r.fallback })),
          ...(humanWolf ? [{ id: humanWolf.player.id, target, human: true }] : []),
        ],
      });
    }

    const seer = agents.find((a) => a.role === "预言家" && a.player.alive);
    if (seer) {
      let r = null;
      if (isHuman(seer)) {
        const checked = seer.priv.checks.map((c) => c.id);
        const pool = players.filter((p) => p.alive && p.id !== seer.player.id && !checked.includes(p.id));
        r = await humanChoice({ type: "seerCheck", day: d, id: seer.player.id, candidates: seatList(pool) });
      } else {
        r = await seer.nightAction(state, "seerCheck");
        // 儿童局新手保护：第 1 夜 AI 预言家保底查中一只小狼。
        // 6 人 2 狼局第一夜查中狼只有 2/5，报「好人是 X」对投票零指引，
        // 孩子第 1 天只能凭感觉乱投，游戏还没开始就输掉了。
        // 孩子自己坐预言家时不干预 —— 那是他的判断，不能替他改。
        if (d === 1) {
          const wolfPool = players.filter((p) => p.alive && p.role === "狼人" && p.id !== seer.player.id);
          const chosen = players.find((p) => p.id === Number(r && r.target) && p.alive);
          if (wolfPool.length && (!chosen || chosen.role !== "狼人")) {
            const guided = wolfPool[Math.floor(Math.random() * wolfPool.length)];
            r = { ...r, target: guided.id, guided: true };
          }
        }
      }
      const t = players.find((p) => p.id === Number(r && r.target) && p.alive && p.id !== seer.player.id);
      if (t) {
        seer.priv.checks.push({ id: t.id, name: t.name, isWolf: t.role === "狼人" });
        seer.refreshSystem();
        log(`  [预言家] ${label(seer.player)} 查验 ${label(t)} → ${t.role === "狼人" ? "调皮小狼" : "善良的好人"}${r.fallback ? "（降级）" : ""}`);
        emit({ type: "seer", day: d, id: seer.player.id, targetId: t.id, targetName: t.name, isWolf: t.role === "狼人", human: isHuman(seer) });
      }
    }

    const witch = agents.find((a) => a.role === "女巫" && a.player.alive);
    let saved = false;
    let poisoned = null;
    if (witch) {
      // 药水不设夜间门槛：第 1 夜就能用。
      // 孩子局真正的难点是"敢不敢做决定"，不是"够不够格"，锁夜数只会让前两夜变成空转。
      const victimP = players.find((p) => p.id === state.nightTarget) || null;
      let r = null;
      if (isHuman(witch)) {
        // 瞌睡药水的可选目标是"除自己以外的存活玩家"。这份名单必须随 ask 一起下发：
        // 前端只认得 candidates，漏传就等于给出一张空菜单，孩子点完药水后无从下手。
        const poisonPool = players.filter((p) => p.alive && p.id !== witch.player.id);
        r = await humanChoice({
          type: "witch",
          day: d,
          id: witch.player.id,
          victim: state.nightTarget,
          victimName: victimP ? victimP.name : "",
          potions: { ...witch.priv.potions },
          candidates: seatList(poisonPool),
        });
      } else {
        r = await witch.nightAction(state, "witch");
      }
      const act = String((r && r.action) || "none");
      // 这一晚她真做了什么 —— prompt 侧"她可以照抄的事实"和闸门侧白名单共用这一份记录
      const fact = {
        day: d,
        victimId: victimP ? victimP.id : null,
        victimName: victimP ? victimP.name : "",
        action: "none",
        targetId: null,
        targetName: "",
      };
      if (act === "save" && witch.priv.potions.save && state.nightTarget) {
        witch.priv.potions.save = false;
        saved = true;
        state.witchSavedDay = d;
        fact.action = "save";
        log(`  [女巫] ${label(witch.player)} 使用解药救 ${state.nightTarget} 号`);
        emit({ type: "witch", day: d, id: witch.player.id, action: "save", targetId: state.nightTarget, human: isHuman(witch) });
      } else if (act === "poison" && witch.priv.potions.poison) {
        const t = players.find((p) => p.id === Number(r.target) && p.alive && p.id !== witch.player.id);
        if (t) {
          witch.priv.potions.poison = false;
          poisoned = t.id;
          fact.action = "poison";
          fact.targetId = t.id;
          fact.targetName = t.name;
          log(`  [女巫] ${label(witch.player)} 使用瞌睡药水 → ${label(t)}`);
          emit({ type: "witch", day: d, id: witch.player.id, action: "poison", targetId: t.id, human: isHuman(witch) });
        }
      }
      if (fact.action === "none") {
        log(`  [女巫] ${label(witch.player)} 今晚不用药`);
        emit({ type: "witch", day: d, id: witch.player.id, action: "none", human: isHuman(witch) });
      }
      witch.priv.witchLog = witch.priv.witchLog || [];
      witch.priv.witchLog.push(fact);
      witch.refreshSystem(); // 私有事实变了，system 尾部要跟着变，否则她念的还是旧剧本
    }

    // 结算
    const deaths = [];
    if (state.nightTarget && !saved) {
      const t = players.find((p) => p.id === state.nightTarget);
      if (t && t.alive) {
        t.alive = false;
        deaths.push(t);
      }
    }
    if (poisoned) {
      const t = players.find((p) => p.id === poisoned);
      if (t && t.alive) {
        t.alive = false;
        deaths.push(t);
      }
    }
    state.lastNightDeaths = deaths;
    log(deaths.length ? `  天亮：${deaths.map(label).join("、")} 去休息了` : "  天亮：平安夜");
    emit({
      type: "dawn",
      day: d,
      humanOut: deaths.some((p) => p.id === seat),
      deaths: deaths.map((p) => ({ id: p.id, name: p.name, role: p.role, roleLabel: roleOf(p) })),
    });

    let w = checkWinner(players);
    if (w.over) {
      winner = w;
      break;
    }

    // ====== 白天发言 ======
    log(`—— 第 ${d} 天 ——`);
    emit({ type: "phase", phase: "day", day: d });

    // 发言顺序每天重新洗牌。原来是按座位号固定走，孩子永远第一个开口 ——
    // AI 听到的第一句永远是「1 号说了话」，于是集火投孩子变成了结构性问题，
    // 不是模型不会玩：它只是在按发言顺序做最省力的推断。洗牌后这条偏置就没了。
    const speakers = shuffle(agents.filter((a) => a.player.alive));
    // 小幽灵位：孩子出局后仍然能说一句，只是没有投票权。
    // 出局即静音的话，孩子会立刻离开屏幕；留一个"还能说话"的位置，这局他才看得完。
    const ghost = seat != null ? agents.find((a) => a.player.id === seat && !a.player.alive) : null;
    if (ghost) speakers.push(ghost);
    emit({ type: "order", day: d, order: speakers.map((a) => ({ id: a.player.id, name: a.player.name, ghost: a === ghost })) });

    for (const a of speakers) {
      checkAbort();
      const isGhost = a === ghost;
      const t0 = Date.now();
      let r;
      if (isHuman(a)) {
        const cards = humanCards(a, state);
        const choice = await humanChoice({ type: "speak", day: d, id: a.player.id, cards, ghost: isGhost });
        const card = cards.find((c) => c.id === (choice && choice.cardId)) || null;
        const target =
          card && card.needsSeat && choice && choice.target
            ? players.find((p) => p.id === Number(choice.target) && p.alive) || null
            : null;
        const said = resolveHumanSpeech(card, target);
        r = { ...said, reason: "（孩子自己选的）", fallback: null, human: true };
      } else {
        r = await a.speak(state);
      }
      const ms = Date.now() - t0;
      state.rounds.push({ id: a.player.id, ms });

      // 提交闸门（第二道）：不管发言来自模型、规则替身还是孩子卡片，
      // 进入 publicLog / events 之前都要过一遍，违规只落安全句、不污染世界。
      const submitted = gate({ type: "speak", day: d, speech: r.speech, ghost: isGhost }, state, a);
      if (!submitted.ok) {
        r = {
          ...r,
          // fix 是一句真实且安全的话（比如女巫照实说出她救的那一号），比沉默保住了信息
          speech: submitted.fix || silenceLine(),
          suspect: [],
          clear: [],
          fallback: r.fallback || `提交闸门(${submitted.code})，改安全句`,
        };
      }

      // 不可信文本净化：publicLog 会被塞进其他角色的 prompt，
      // 孩子/模型说的话不能伪造记录头、章节头或"主持人："说话人前缀。
      const safeSpeech = neutralize(r.speech);
      state.publicLog.push({ id: a.player.id, name: a.player.name, speech: safeSpeech, ghost: isGhost });
      state.events.push({
        type: "speak",
        id: a.player.id,
        name: a.player.name,
        role: a.role,
        alive: !isGhost,
        ghost: isGhost,
        speech: safeSpeech,
        // 说话那一刻已经出局的人（审计用：活人提到死人 = 状态错乱）
        deadAt: state.players.filter((p) => !p.alive).map((p) => ({ id: p.id, name: p.name })),
      });
      a.applyBelief(r.suspect, r.clear);

      // 公开指认会产生社会压力：被指认者被其他人加一点怀疑
      for (const other of agents) {
        if (other === a || !other.player.alive) continue;
        for (const sid of r.suspect) {
          const k = Number(sid);
          if (Number.isFinite(k) && k !== other.player.id) {
            other.belief[k] = Math.min(100, other.suspicionOf(k) + 4);
          }
        }
      }

      log(`  ${label(a.player)}（${roleOf(a.player)}${isGhost ? "·小幽灵" : ""}）：「${safeSpeech}」${r.fallback ? "  ← 降级" : ""} ${ms}ms`);
      emit({
        type: "speech",
        day: d,
        id: a.player.id,
        name: a.player.name,
        role: seat == null ? a.role : undefined,
        roleLabel: seat == null || a.player.id === seat ? roleOf(a.player) : undefined,
        human: isHuman(a),
        ghost: !!isGhost,
        speech: safeSpeech,
        suspect: r.suspect,
        ms,
        fallback: !!r.fallback,
      });

      // ====== 社会机制：有人自报预言家/报查验，其他人要不要信 ======
      const claim = detectClaim(r.speech);
      if (claim) applyClaim(agents, a, claim, state);
    }

    // ====== 投票（同时投，可并行） ======
    const alive = agents.filter((a) => a.player.alive);
    const votes = await Promise.all(
      alive.map(async (a) => {
        if (isHuman(a)) {
          const legal = state.players.filter((p) => p.alive && p.id !== a.player.id);
          const picked = await humanChoice({ type: "vote", day: d, id: a.player.id, candidates: seatList(legal) });
          const lid = Number(picked && picked.vote);
          const target = legal.some((p) => p.id === lid) ? lid : a.voteTarget(state);
          return { voter: a.player.id, role: a.role, mateIds: a.mateIds, target, reason: "（孩子自己选的）", human: true };
        }
        const r = await a.vote(state);
        return { voter: a.player.id, role: a.role, mateIds: a.mateIds, target: r.vote, reason: r.reason };
      })
    );
    for (const v of votes) {
      const voter = agents.find((x) => x.player.id === v.voter);
      const legal = state.players.filter((p) => p.alive && p.id !== v.voter).map((p) => p.id);
      const submitted = gate({ type: "vote", day: d, target: v.target, legal }, state, voter);
      if (!submitted.ok) {
        v.target = voter.voteTarget(state);
        v.fallback = `提交闸门(${submitted.code})，改投合法目标`;
      }
      state.events.push({ type: "vote", ...v });
    }

    let result = tally(votes);
    let outId = result.top;
    let tieNote = "";

    let revotes = [];
    if (outId == null && result.tie.length > 1) {
      // 平票时优先尊重孩子那一票：他不该因为"大人随机"而白选一次
      const humanBallot = votes.find((v) => v.human);
      if (humanBallot && result.tie.includes(humanBallot.target)) {
        outId = humanBallot.target;
        tieNote = `（${result.tie.join("、")} 号平票，这次听小主角的）`;
      } else {
        tieNote = `（${result.tie.join("、")} 号平票，重投一次）`;
        const tieSeats = result.tie
          .map((id) => players.find((p) => p.id === id))
          .filter(Boolean)
          .map((p) => ({ id: p.id, name: p.name }));
        revotes = await Promise.all(
          alive
            .filter((a) => !result.tie.includes(a.player.id))
            .map(async (a) => {
              if (isHuman(a)) {
                // 重投也必须问孩子：他不在平票名单里，不等于可以让 AI 替他改票
                const picked = await humanChoice({
                  type: "vote",
                  day: d,
                  id: a.player.id,
                  candidates: tieSeats,
                  runoff: true,
                  tie: result.tie.slice(),
                });
                const lid = Number(picked && picked.vote);
                return {
                  voter: a.player.id,
                  target: result.tie.includes(lid) ? lid : result.tie[0],
                  human: true,
                };
              }
              const r = await a.vote(state);
              let v = r.vote;
              if (!result.tie.includes(v)) v = result.tie[0];
              return { voter: a.player.id, target: v };
            })
        );
        const r2 = tally(revotes);
        outId = r2.top;
        if (outId == null) tieNote += " 仍然平票，今天没人出局";
      }
    }

    log(
      "  投票：" +
        votes.map((v) => `${v.voter}→${v.target}`).join("  ") +
        (tieNote ? `  ${tieNote}` : "")
    );

    emit({
      type: "vote",
      day: d,
      votes: votes.map((v) => ({ voter: v.voter, target: v.target, human: !!v.human })),
      tie: result.tie,
      runoff: revotes.length > 0,
      revotes: revotes.map((v) => ({ voter: v.voter, target: v.target, human: !!v.human })),
      out: outId,
      note: tieNote,
    });

    if (outId != null) {
      const out = players.find((p) => p.id === outId);
      if (out && out.alive) {
        out.alive = false;
        if (out.role === "预言家") seerVotedOut = true;
        log(`  出局：${label(out)}（${roleOf(out)}）`);
        emit({ type: "out", day: d, id: out.id, name: out.name, role: out.role, roleLabel: roleOf(out), human: out.id === seat });
      }
    } else {
      log("  今天没有人出局");
    }

    w = checkWinner(players);
    if (w.over) {
      winner = w;
      break;
    }
  }

  if (!winner) winner = { winner: "draw", text: "超过最大天数，无结果" };

  const auditResult = audit(state);
  emit({ type: "end", winner: winner.winner, text: winner.text, humanSeat: seat });
  return {
    winner: winner.winner,
    winnerText: winner.text,
    players,
    audit: auditResult,
    rounds: state.rounds,
    seerVotedOut,
    memoryWrites: agents.reduce((n, a) => n + a.memoryWrites, 0),
    state,
  };
}

export { stats };
