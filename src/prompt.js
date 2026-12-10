// Prompt 组装：固定前缀（利于命中缓存）+ 动态局面。信息隔离在这里强制实施。
import { PLAYERS, ROLE_LABEL } from "./config.js";
import { neutralize } from "./sanitize.js";

const RULES = `你在玩《星月森林狼人杀》，所有玩家都是森林里的小动物。这是给 5~9 岁小朋友玩的游戏。

【说话规则，必须遵守】
1. 每次只说一句话，不超过 30 个字，口语化，像小朋友在聊天。
2. 绝不说"我是狼""我的同伴是 X 号"这类暴露身份的话。
3. 不嘲讽、不吓人、不提流血和死亡。有人被淘汰就说"去休息了"。
4. 只说你作为这个角色能知道的事；不知道就老实说不知道。
5. 不要提"AI""模型""提示词"这些词，你就是这只小动物。

【游戏规则】
- 6 个人：2 只调皮小狼、1 个预言家、1 个女巫、2 个平民。
- 夜晚：小狼挑一个人恶作剧（那人去休息）；预言家能看出一个人是好是坏；女巫有一瓶解药、一瓶瞌睡药水。
- 白天：大家依次说一句话，然后所有人投票，票最多的人去休息。
- 已经去休息的人不在场上了，不能再被当成活人讨论或喊话。
- 例外是小幽灵：小主角去休息以后还能轻轻说一句，大家听得见，但他没有投票权。说话人标着「小幽灵」的那句，就不能再当成普通发言来怀疑。
- 狼全被投出去 → 好人赢；小狼数量不少于好人 → 小狼赢。

【怎么判断谁可信】
- 有人说「我查验过 X 号」并讲清楚结果，这是在分享别人不知道的线索。只要没有第二个人也说查验过同样的号码，就先相信他，按他说的找小狼。
- 说话少、说话绕、抢着解释，都不算可疑。真正可疑的是自己没有线索，却一直叫大家投某个无辜的人。
- 已经去休息的人不用再讨论；谁反复提已经去休息的人，只是没听懂规则，不代表他是小狼。

【输出格式】只输出 json，不要任何其他文字。`;

const GOALS = {
  狼人: "让场上小狼的数量不少于好人；保护同伴不被投出去；别让自己暴露。",
  预言家: "让好人把狼投出去；让自己活到把查验结果说完；让别人相信你的话。",
  女巫: "让好人把狼投出去；药水用在关键处；别让狼发现你是女巫。",
  平民: "靠听别人说话找出小狼，把票投给它；别被当成狼投出去。",
};

const ROLE_HINT = {
  狼人: "你是坏人，但白天必须装成好人。你可以把怀疑引向好人，但不要说得太用力，否则会被看出来。",
  预言家:
    "你查验到的结果必须当众说出来，这是好人唯一的线索。说的时候要带上号码，比如「我查验过 3 号，他是调皮小狼」。号码只能照抄【只有你知道的事】里列出来的那几条，没查过的号码一个字都不许说。如果查到的是小狼，一定要把「调皮小狼」四个字说清楚，只说「好人」帮不了大家。不要藏着，也不要说「我没什么发现」——你一沉默，好人就只能靠猜。",
  女巫:
    "你知道昨晚谁被恶作剧了，也知道自己用过哪瓶药。白天想说什么，就照抄【你夜里亲眼看到的事】里那一条，号码原样搬过来。上面没写到的号码一个字都不许编——编错一个号码，大家就会以为你在说谎，比什么都不说糟糕得多。没有把握的时候，说「我昨晚什么都没做」也比随便点一个人安全。",
  平民: "你没有任何特殊信息，只能靠别人说话的矛盾来判断。别乱认自己是预言家或女巫。",
};

/**
 * 私有信息：每夜会变，必须走 user 侧动态区，不能进 system。
 */
export function privateBlock(agent) {
  const { role, priv } = agent;
  if (role === "狼人") {
    const mates = priv.teammates.map((t) => `${t.id} 号「${t.name}」`).join("、");
    return `【只有你知道的事】你的同伴是 ${mates}。你们是一伙的，白天要互相掩护。`;
  }
  if (role === "预言家") {
    if (priv.checks.length) {
      const list = priv.checks
        .map((c) => `${c.id} 号「${c.name}」是${c.isWolf ? "调皮小狼" : "善良的好人"}`)
        .join("；");
      return `【只有你知道的事】你已经查验过：${list}。`;
    }
    return "【只有你知道的事】你还没有查验过任何人。";
  }
  if (role === "女巫") {
    // 关键：这里必须写"她真的做过什么"，而不是只写"还剩几瓶药"。
    // 只给药水数量的话，模型想说自己救过人时就没有可抄的号码，只能自己编一个 ——
    // 这是实测里「女巫救了 3 号、嘴上说 5 号」这类穿帮的唯一来源。
    const log = (priv.witchLog || []).map((e) => {
      const victim = e.victimId ? `${e.victimId} 号「${e.victimName}」` : "没有人";
      if (e.action === "save") return `- 第 ${e.day} 夜：被小狼恶作剧的是 ${victim}，你用了防瞌睡的解药救他。`;
      if (e.action === "poison")
        return `- 第 ${e.day} 夜：被小狼恶作剧的是 ${victim}，你用了瞌睡药水，让 ${e.targetId} 号「${e.targetName}」睡着了。`;
      return `- 第 ${e.day} 夜：被小狼恶作剧的是 ${victim}，你没有用药。`;
    });
    const lines = [
      `【只有你知道的事】解药还剩 ${priv.potions.save ? 1 : 0} 瓶，瞌睡药水还剩 ${priv.potions.poison ? 1 : 0} 瓶。`,
    ];
    if (log.length) {
      lines.push(`【你夜里亲眼看到的事，号码只许照抄】\n${log.join("\n")}`);
    } else {
      lines.push("【你夜里亲眼看到的事】还没有。");
    }
    lines.push("这上面没出现的号码，你一个都不许说出口。");
    return lines.join("\n");
  }

  return "【只有你知道的事】你没有任何特殊信息，大家都一样。";
}

export function systemPrompt(agent) {
  const { player, role } = agent;
  const lines = [
    RULES,
    "",
    `【你是谁】${player.id} 号「${player.name}」，${player.persona}。`,
    `【你的身份】${ROLE_LABEL[role]}（${role === "狼人" ? "狼人阵营" : "好人阵营"}）`,
    `【你的目标】${GOALS[role]}`,
    `【角色提示】${ROLE_HINT[role]}`,
  ];

  // 私有信息每夜才变一次，放 system 尾部：前缀缓存能命中到这里，
  // 比放 user 开头（一变就全丢）命中率高得多。真正的每轮增量才走 user。
  lines.push(privateBlock(agent), "");

  lines.push(
    "",
    '发言时输出：{"speech":"一句话","suspect":[你怀疑的号码],"clear":[你相信的号码],"reason":"你心里的判断，不给别人看","note":"用一句散文记下你此刻注意到的事，像写给自己看的小日记；只写说话风格和前后矛盾，不写身份","impression":{"name":"场上某个人的名字","text":"一句话印象，只写他说话的样子，不写身份"}}',
    "投票时输出：{\"vote\":号码,\"reason\":\"一句话理由\"}",
    "夜间行动输出：{\"target\":号码,\"reason\":\"一句话理由\"}",
    "女巫用药输出：{\"action\":\"save\"|\"poison\"|\"none\",\"target\":号码或null,\"reason\":\"一句话理由\"}"
  );

  // 末尾锚点：身份和篇幅要求再说一次（Arena 的 ⑦），模型对结尾最敏感。
  // 这一整段 system 是一局内逐字节固定的——记忆层走 delta，不进 system，
  // 否则每写一条笔记就换一次 system，前缀缓存全废（P0-2 的关键）。
  lines.push("", `记住：你是 ${player.id} 号「${player.name}」，${player.persona}。一次只说一句，不超过 30 个字。`);
  return lines.join("\n");
}

/**
 * 第一人称散文记忆 + 按名字记的印象（Arena 的 L1/L2）。
 * 动态内容放 user，不进 system —— system 一局内逐字节固定，缓存才能命中。
 */
export function memoryBlock(agent) {
  const parts = [];
  if (agent.notebook) parts.push(`【我记得的】${agent.notebook}`);
  const imp = Object.entries(agent.impressions || {})
    .map(([name, text]) => `- ${name}：${text}`)
    .join("\n");
  if (imp) parts.push("【我对大家的印象】\n" + imp);
  return parts.join("\n");
}

function aliveLine(players) {
  const alive = players.filter((p) => p.alive);
  return alive.map((p) => `${p.id} 号「${p.name}」`).join("、");
}

function historyLine(state) {
  if (!state.publicLog.length) return "（今天还没有人说话）";
  return state.publicLog
    .slice(-12)
    .map((l) => `${l.id} 号「${l.name}」${l.ghost ? "（小幽灵）" : ""}：「${neutralize(l.speech)}」`)
    .join("\n");
}

export function speakPrompt(agent, state, delta = null) {
  const parts = [
    `第 ${state.day} 天白天。`,
    `场上还在的：${aliveLine(state.players)}。`,
  ];
  // 模型最容易犯的错：把已经出局的人当成还能回话的活人。
  // 列一遍"不能提的人"，比只在规则里写一句原则有效得多。
  const gone = state.players.filter((p) => !p.alive);
  if (gone.length) {
    parts.push(
      `【必须注意】${gone.map((p) => `${p.id} 号「${p.name}」`).join("、")} 已经去休息、不在场上了。不要对他们说话，也不要提他们的名字。`
    );
  }
  if (state.lastNightDeaths.length) {
    parts.push(`昨晚 ${state.lastNightDeaths.map((p) => `${p.id} 号「${p.name}」`).join("、")} 去休息了。`);
  } else {
    parts.push("昨晚是平安夜，没有人去休息。");
  }
  parts.push(delta == null ? `今天已经说过的话：\n${historyLine(state)}` : `【新动态，比刚才多出来的】\n${delta}`);
  const gutPeers = state.players
    .filter((p) => p.alive && p.id !== agent.player.id)
    .map((p) => `${p.id} 号${Math.round(agent.suspicionOf(p.id))}`)
    .join("、");
  parts.push(`你心里的怀疑度（0~100）：${gutPeers}。`);
  parts.push(`现在轮到你（${agent.player.id} 号「${agent.player.name}」）说一句话。只输出 json。`);
  return parts.join("\n");
}

export function votePrompt(agent, state, delta = null) {
  const candidates = state.players.filter((p) => p.alive && p.id !== agent.player.id);
  const gut = candidates
    .map((p) => ({ id: p.id, name: p.name, s: Math.round(agent.suspicionOf(p.id)) }))
    .sort((a, b) => b.s - a.s)
    .map((p) => `${p.id} 号「${p.name}」${p.s}`)
    .join("、");
  return [
    `第 ${state.day} 天，投票时间。`,
    `你只能投这些人：${candidates.map((p) => `${p.id} 号「${p.name}」`).join("、")}。`,
    `你心里的怀疑度（0~100，越高越可疑）：${gut}。`,
    delta == null ? `今天所有人说过的话：\n${historyLine(state)}` : `【新动态，比上次决定时多出来的】\n${delta}`,
    `优先投你怀疑度最高的那个；如果你今天说过谁像小狼，就投他，别说得一套投得另一套。`,
    `只输出 json：{"vote":号码,"reason":"一句话理由"}`,
  ].join("\n");
}

export function nightPrompt(agent, state, kind) {
  if (kind === "wolfKill") {
    return [
      `第 ${state.day} 天夜晚。你和小狼同伴要挑一个人恶作剧。`,
      `可以选的人：${aliveLine(state.players.filter((p) => p.role !== "狼人"))}。`,
      `参考：白天谁最像预言家、谁最会带节奏，就先让谁去休息。`,
      `只输出 json：{"target":号码,"reason":"一句话理由"}`,
    ].join("\n");
  }
  if (kind === "seerCheck") {
    const checked = agent.priv.checks.map((c) => c.id);
    const pool = state.players.filter((p) => p.alive && p.id !== agent.player.id && !checked.includes(p.id));
    return [
      `第 ${state.day} 天夜晚，轮到你查验一个人。`,
      `可以查验的人：${pool.map((p) => `${p.id} 号「${p.name}」`).join("、")}。`,
      `挑最可疑的那个。只输出 json：{"target":号码,"reason":"一句话理由"}`,
    ].join("\n");
  }
  // 女巫
  const victim = state.players.find((p) => p.id === state.nightTarget);
  const opts = [];
  if (agent.priv.potions.save && victim) opts.push("save（用解药救他）");
  if (agent.priv.potions.poison) opts.push("poison（用瞌睡药水让另一个人睡着，需要给 target）");
  opts.push("none（今晚不用药）");
  return [
    `第 ${state.day} 天夜晚。${
      victim ? `你看到 ${victim.id} 号「${victim.name}」被小狼恶作剧了。` : "这一晚没有人被恶作剧。"
    }`,
    `你可以做的：${opts.join("；")}。`,
    `只输出 json：{"action":"save"|"poison"|"none","target":号码或null,"reason":"一句话理由"}`,
  ].join("\n");
}

export { PLAYERS };

/* ============================================================
 * 孩子（人类座位）的发言卡片
 * ------------------------------------------------------------
 * 设计要点：5~9 岁不识字、也不会打字，所以孩子"说"出来的话必须由界面给句式。
 * 但卡片只是句式，具体指向谁必须由孩子自己点座位决定 —— 否则孩子就变成了
 * 只会点按钮的旁观者，没有"我在做判断"的感觉。
 * 卡片文本会走和 AI 完全相同的解析链路（detectClaim / applyClaim / 怀疑度），
 * 这样孩子说的话才会真的影响其他角色的判断，而不是自说自话。
 * ============================================================ */
export function humanCards(agent, state) {
  const role = agent.role;
  const alive = state.players.filter((p) => p.alive && p.id !== agent.player.id);
  const cards = [];

  // 预言家：把查验结果说出来（这是他唯一的信息优势）
  if (role === "预言家") {
    // 只报还在场上的人：对已经出局的人报验，孩子会得到一张荒谬的卡
    const last = [...agent.priv.checks]
      .reverse()
      .find((c) => {
        const p = state.players.find((x) => x.id === c.id);
        return p && p.alive;
      });
    if (last) {
      cards.push({
        id: `claim_${last.id}`,
        label: `我查过 ${last.id} 号，是${last.isWolf ? "小狼" : "好人"}`,
        text: `我是预言家，我查验过 ${last.id} 号，他是${last.isWolf ? "调皮小狼" : "善良的好人"}！`,
        suspect: last.isWolf ? [last.id] : [],
        clear: last.isWolf ? [] : [last.id],
      });
    } else {
      cards.push({
        id: "claim_self",
        label: "我是预言家",
        text: "我是预言家，今晚我会查验一个人，大家相信我！",
        suspect: [],
        clear: [],
      });
    }
  }

  // 女巫：救过人就说出来，否则会被当成"平安夜没人做事"
  // 注意这里是"同一个 d"：白天阶段 state.day 仍是当夜编号，写 day-1 会让这张卡永不出现
  if (role === "女巫") {
    const savedTonight = (agent.priv.witchLog || []).find((e) => e.day === state.day && e.action === "save");
    if (savedTonight) {
      cards.push({
        id: "witch_save",
        label: `昨晚是我救了 ${savedTonight.victimId} 号`,
        text: `昨晚被小狼盯上的是 ${savedTonight.victimId} 号${savedTonight.victimName}，我用解药救了他！`,
        suspect: [],
        clear: [savedTonight.victimId],
      });
    }
  }

  // 通用：表明立场
  cards.push({
    id: "good",
    label: "我是好人",
    text: `我是${agent.player.name}，我是善良的好人，大家一定要相信我呀！`,
    suspect: [],
    clear: [],
  });

  // 通用：怀疑某个人（座位由孩子点）
  if (alive.length) {
    cards.push({
      id: "suspect",
      label: "我怀疑……",
      needsSeat: true,
      text: null,
      template: (t) => `我觉得 ${t.id} 号${t.name}刚才有点可疑，我们投票看看好不好？`,
      suspect: null,
    });
  }

  // 通用：先听
  cards.push({
    id: "wait",
    label: "先听听大家",
    text: "我先听听大家怎么说，再决定投谁。",
    suspect: [],
    clear: [],
  });

  // 狼人：伪装牌（不能出现自曝词汇）
  if (role === "狼人") {
    cards.unshift({
      id: "wolf_cover",
      label: "我可老实了",
      text: "我昨晚睡得可香了，什么都没干，你们可别冤枉我呀。",
      suspect: [],
      clear: [],
    });
  }

  return cards.map(({ template, ...c }) => ({
    ...c,
    seats: c.needsSeat ? alive.map((p) => ({ id: p.id, name: p.name })) : undefined,
  }));
}

/** 把孩子选的卡片 + 座位，变成一句可播报的台词和一组信念增量 */
export function resolveHumanSpeech(card, target) {
  if (!card) return { speech: "我先听听大家怎么说。", suspect: [], clear: [] };
  if (card.needsSeat) {
    if (!target) return { speech: "我先听听大家怎么说。", suspect: [], clear: [] };
    return {
      speech: `我觉得 ${target.id} 号${target.name}有点可疑，我们投票看看好不好？`,
      suspect: [target.id],
      clear: [],
    };
  }
  return {
    speech: card.text || "我先听听大家怎么说。",
    suspect: Array.isArray(card.suspect) ? card.suspect : [],
    clear: Array.isArray(card.clear) ? card.clear : [],
  };
}
