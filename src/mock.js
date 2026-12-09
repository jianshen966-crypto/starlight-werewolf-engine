// 无 Key 或调用失败时的规则替身：保证游戏永远能走完（也是线上降级路径）
const GOOD_LINES = [
  "我昨晚一直在自己屋里，我是好人。",
  "我觉得刚才有人说话有点急，我不太确定。",
  "先听听大家怎么说吧，我有点拿不准。",
  "我是好人，大家别投我，我们一起找小狼。",
];

const WOLF_LINES = [
  "我昨晚睡得很香，真的什么都没做。",
  "我是好人呀，别看我，我胆子最小了。",
  "我们先把最可疑的投出去吧，别乱猜。",
];

export function mockDecision(agent, kind, state) {
  const others = state.players.filter((p) => p.alive && p.id !== agent.player.id);
  const mates = agent.role === "狼人" ? agent.priv.teammates.map((t) => t.id) : [];
  const nonMates = others.filter((p) => !mates.includes(p.id));
  const pick = (arr) => (arr.length ? arr[Math.floor(Math.random() * arr.length)] : others[0]);

  if (kind === "speak") {
    const pool = agent.role === "狼人" ? WOLF_LINES : GOOD_LINES;
    const line = pool[Math.floor(Math.random() * pool.length)];
    const suspect = pick(nonMates);
    return {
      speech: line,
      suspect: suspect ? [suspect.id] : [],
      clear: [],
      reason: "（规则替身）",
    };
  }

  if (kind === "vote") {
    const target = agent.voteTarget(state, mates);
    return { vote: target, reason: "（规则替身）" };
  }

  if (kind === "wolfKill") {
    const target = pick(nonMates.filter((p) => p.role !== "狼人"));
    return { target: target?.id ?? null, reason: "（规则替身）" };
  }

  if (kind === "seerCheck") {
    const checked = agent.priv.checks.map((c) => c.id);
    const pool = others.filter((p) => !checked.includes(p.id));
    const target = pick(pool);
    return { target: target?.id ?? null, reason: "（规则替身）" };
  }

  if (kind === "witch") {
    const victim = state.players.find((p) => p.id === state.nightTarget);
    if (victim && agent.priv.potions.save && Math.random() < 0.6) {
      return { action: "save", target: victim.id, reason: "（规则替身）" };
    }
    return { action: "none", target: null, reason: "（规则替身）" };
  }

  return {};
}
