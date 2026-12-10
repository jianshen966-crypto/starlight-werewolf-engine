// 孩子局的规则替身回归：不调模型，只验证「随机发言顺序 / 小幽灵位 / 事实闸门」这三条接线。
// 用法：node test/human-mock.mjs [局数]
import { playGame } from "../src/game.js";
import { gate, gateStats, silenceLine } from "../src/judge.js";

const N = Math.max(1, Number(process.argv[2] || 12) || 12);

/* ---------- 一、事实闸门：号码只能来自真做过的事 ---------- */
function mkAgent(role, priv, alive = true) {
  return {
    role,
    priv,
    player: { id: 1, name: "星月兔", alive },
    isWolf: role === "狼人",
  };
}

const cases = [];
function expectGate(label, agent, speech, wantOk, wantCode) {
  const state = { day: 1, players: [] };
  const r = gate({ type: "speak", day: 1, speech, ghost: !!label.ghost }, state, agent);
  const pass = r.ok === wantOk && (!wantCode || r.code === wantCode);
  cases.push({ label, pass, got: r.ok ? "ok" : r.code, fix: r.fix });
}

const witchSaved3 = mkAgent("女巫", {
  potions: { save: false, poison: true },
  witchLog: [{ day: 1, victimId: 3, victimName: "斗笠鼠侠", action: "save", targetId: null, targetName: "" }],
});
expectGate("女巫说自己救了 3 号（真）", witchSaved3, "我昨天用解药救了 3 号，他没事！", true);
expectGate("女巫说自己救了 5 号（假）", witchSaved3, "我昨天用解药救了 5 号，他没事！", false, "FACT_SAVE_LIE");
expectGate("女巫引用别人号码（不算撒谎）", witchSaved3, "我刚才听 5 号说他怀疑 4 号。", true);

const witchNoSave = mkAgent("女巫", {
  potions: { save: true, poison: true },
  witchLog: [{ day: 1, victimId: 2, victimName: "仓鼠骑士", action: "none", targetId: null, targetName: "" }],
});
expectGate("女巫没用解药却说救了人", witchNoSave, "我救的是 2 号，不用怕。", false, "FACT_SAVE_LIE");

const seer2 = mkAgent("预言家", { checks: [{ id: 2, name: "仓鼠骑士", isWolf: true }] });
expectGate("预言家报自己查过的 2 号（真）", seer2, "我查验过 2 号，他是调皮小狼。", true);
expectGate("预言家报没查过的 6 号（假）", seer2, "我查验过 6 号，他是调皮小狼。", false, "FACT_CHECK_LIE");

const deadHuman = mkAgent("平民", {}, false);
expectGate("出局的人普通发言仍被拦", deadHuman, "我觉得 3 号可疑。", false, "DEAD");
const ghostAgent = mkAgent("平民", {}, false);
const ghostState = { day: 1, players: [] };
const ghostOk = gate({ type: "speak", day: 1, speech: "我觉得 3 号可疑。", ghost: true }, ghostState, ghostAgent);

/* ---------- 二、跑真流程 ---------- */
const firstSpeakers = {};
let ghostGames = 0;
let ghostAsks = 0;
let auditErrors = [];
const humanRoles = {};   // 主角每局拿到的身份
let plainDealt = 0;      // 主角拿到平民的次数 —— 必须永远是 0

for (let i = 0; i < N; i += 1) {
  let day1First = null;
  let sawGhostAsk = false;
  const out = await playGame({
    quiet: true,
    humanSeat: 1,
    maxDays: 5,
    askHuman: async (p) => {
      if (p.type === "speak") {
        if (p.ghost) { sawGhostAsk = true; ghostAsks += 1; }
        const card = (p.cards || [])[0];
        return { type: "speak", cardId: card && card.id };
      }
      if (p.type === "vote") {
        const c = (p.candidates || [])[0];
        return { type: "vote", vote: c && c.id };
      }
      if (p.type === "witch") return { type: "witch", action: "none" };
      if (p.type === "wolfKill" || p.type === "seerCheck") {
        const c = (p.candidates || [])[0];
        return { type: p.type, target: c && c.id };
      }
      return null;
    },
    onEvent: (ev) => {
      if (ev.type === "deal") {
        const me = (ev.players || []).find((p) => p.id === ev.humanSeat);
        const r = me && me.role;
        humanRoles[r] = (humanRoles[r] || 0) + 1;
        if (r === "平民") plainDealt += 1;
        // 别人的身份一律不许下发（孩子模式只看得到自己那张牌）
        const leaked = (ev.players || []).filter((p) => p.id !== ev.humanSeat && p.role);
        if (leaked.length) auditErrors.push(`发牌泄漏身份：${leaked.map((p) => p.id).join(",")}`);
      }
      // 首位发言靠 order 事件判断，不能靠"孩子那次 ask"——那只说明他排第几
      if (ev.type === "order" && ev.day === 1 && day1First == null) day1First = ev.order[0].id;
    },
  });
  if (day1First != null) firstSpeakers[day1First] = (firstSpeakers[day1First] || 0) + 1;
  if (sawGhostAsk) ghostGames += 1;
  auditErrors = auditErrors.concat(out.audit.errors);
}

const bad = cases.filter((c) => !c.pass);
console.log("── 事实闸门 ──");
for (const c of cases) console.log(`  ${c.pass ? "✓" : "×"} ${c.label} → ${c.got}${c.fix ? `（改成：${c.fix}）` : ""}`);
console.log(`  ${ghostOk.ok ? "✓" : "×"} 小幽灵发言放行`);
console.log("── 流程 ──");
console.log(`  主角身份分布：${JSON.stringify(humanRoles)}（平民必须是 0）`);
console.log(`  第1天首位发言分布：${JSON.stringify(firstSpeakers)}（应被打散，不能全是 1）`);
console.log(`  出现过小幽灵的局：${ghostGames}/${N} 局 · 幽灵发言请求 ${ghostAsks} 次`);
console.log(`  审计错误：${auditErrors.length} 条`);
auditErrors.slice(0, 5).forEach((e) => console.log(`    × ${e}`));
console.log(`  闸门：检查 ${gateStats.checked} · 拦截 ${gateStats.rejected}（${JSON.stringify(gateStats.byCode)}）`);

const orderSpread = Object.keys(firstSpeakers).length;
process.exit(
  bad.length === 0 && ghostOk.ok && auditErrors.length === 0 && orderSpread > 1 && plainDealt === 0 ? 0 : 1
);
