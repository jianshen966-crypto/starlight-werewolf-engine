// 增量状态差异：只发「能改变决策的变化」，不每轮重发整块局面。
// 对应 Arena-Agents app/agents/delta.py 的 diff_board 思路。
// 刻意保留三样东西：报验摘要（可信度载体）、已出局名单（防穿帮）、怀疑度（投票依据）。
import { neutralize } from "./sanitize.js";

export function snapshot(state) {
  return {
    day: state.day,
    logLen: state.publicLog.length,
    deadIds: state.players.filter((p) => !p.alive).map((p) => p.id),
  };
}

function claimLines(state) {
  const claims = state.claims || [];
  if (!claims.length) return "";
  const lines = claims.map((c) => {
    const verdict = c.verdict === "wolf" ? "调皮小狼" : c.verdict === "good" ? "好人" : "还没说清";
    return `- ${c.claimant} 号说查验过 ${c.target} 号是${verdict}${c.conflict ? "（有人对跳，先别全信）" : ""}`;
  });
  return "【场上报验】\n" + lines.join("\n");
}

/**
 * prev = 该 Agent 上次做决定时的 snapshot()。返回可直接拼进 user prompt 的增量文本。
 * null 表示没有新变化 —— 调用方仍需带报验/怀疑度锚点，不能真的一句不发。
 */
export function diffState(prev, state, meId) {
  const out = [];
  const cur = snapshot(state);
  if (!prev || prev.day !== cur.day) out.push(`现在是第 ${cur.day} 天。`);

  const newDead = cur.deadIds.filter((id) => !(prev?.deadIds || []).includes(id));
  if (newDead.length) out.push(`${newDead.join("、")} 号已经去休息了，别再对他们说话。`);

  const start = prev?.logLen ?? 0;
  // 最多回看 6 条：跨天累积时 delta 不比原来的全量历史长；报验另有锚点，不会丢信息
  const fresh = state.publicLog.slice(Math.max(start, state.publicLog.length - 6));
  if (fresh.length) {
    out.push(
      "新说的话：\n" +
        fresh
          .map((l) => `${l.id} 号「${l.name}」${l.ghost ? "（小幽灵）" : ""}：「${neutralize(l.speech)}」`)
          .join("\n")
    );
  }

  const claims = claimLines(state);
  if (claims) out.push(claims);
  return out.length ? out.join("\n") : "（没有新消息。结合你记得的事，说一句吧。）";
}
