// 身份卡定点验证：翻牌 → 收好 → 飞到最左侧常驻 → 点小卡再看一次 → 该做决定时自动让位。
// 前置：PORT=8891 node src/server.js 已在跑。用法：node test/e2e-rolecard.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";

const PORT = 8891;
const PAGE = `http://127.0.0.1:${PORT}/`;
const CDP_PORT = 9337;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    `--remote-debugging-port=${CDP_PORT}`,
    "--user-data-dir=/tmp/cdp-wolf-card",
    "--no-first-run",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-sandbox",
    "--disable-software-rasterizer",
    "--autoplay-policy=no-user-gesture-required",
    "--window-size=1024,768",
    "about:blank",
  ],
  { stdio: "ignore" }
);
process.on("exit", () => { try { chrome.kill(); } catch {} });

async function findTarget() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {}
    await sleep(250);
  }
  throw new Error("找不到 CDP 页面目标");
}

const target = await findTarget();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let seq = 0;
const waiting = new Map();
const errors = [];
ws.onmessage = (e) => {
  let m;
  try { m = JSON.parse(typeof e.data === "string" ? e.data : Buffer.from(e.data).toString("utf8")); } catch { return; }
  if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); return; }
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((a) => a.value || a.description || "").join(" "));
  if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.method === "Inspector.targetCrashed") errors.push("targetCrashed");
};
const cmd = (method, params = {}) => {
  const id = ++seq;
  return new Promise((resolve) => { waiting.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
};
async function ev(expression) {
  const r = await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  const d = r.result;
  if (d?.exceptionDetails) return { __err: d.exceptionDetails.exception?.description || d.exceptionDetails.text };
  return d?.result?.value;
}
const shot = async (name) => {
  const r = await cmd("Page.captureScreenshot", { format: "png" });
  if (r.result?.data) fs.writeFileSync(`/tmp/wolf-card-${name}.png`, Buffer.from(r.result.data, "base64"));
};

await cmd("Page.enable");
await cmd("Runtime.enable");
await cmd("Page.navigate", { url: PAGE });
await sleep(2200);

// 关掉首屏，并把声音关掉：这里只验视觉与几何，不要 TTS 干扰时序
await ev(`document.getElementById('start-screen').hidden = true; muted = true; true`);

const out = [];
const check = (label, ok, detail = "") => out.push({ label, ok, detail });

/* ① 发牌 → 牌背朝上 */
await ev(`handle({ type: "deal", humanSeat: 1, say: "",
  players: [
    { id: 1, name: "星月兔", role: "预言家", human: true },
    { id: 2, name: "仓鼠骑士" }, { id: 3, name: "斗笠鼠侠" }, { id: 4, name: "卫衣河马" },
    { id: 5, name: "耳机毛球" }, { id: 6, name: "武士柴犬" }
  ] }); true`);
await sleep(200);
const dealt = await ev(`({
  revealShown: !document.getElementById('role-reveal').hidden,
  flipped: document.getElementById('rc-flip').classList.contains('flipped'),
  miniHidden: document.getElementById('role-mini').hidden,
  front: document.getElementById('rc-front').textContent.replace(/\\s+/g, ' ').trim()
})`);
check("发牌后立刻亮牌背", dealt.revealShown && !dealt.flipped, JSON.stringify(dealt));
check("牌面素材已就位", /预言家/.test(dealt.front) && /好人阵营/.test(dealt.front), dealt.front);
check("收好之前左侧小卡不出现", dealt.miniHidden === true, String(dealt.miniHidden));
await shot("back");

/* ② 0.46s 后自动翻面 */
await sleep(600);
const flipped = await ev(`({
  flipped: document.getElementById('rc-flip').classList.contains('flipped'),
  rect: (() => { const r = document.getElementById('rc-flip').getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()
})`);
check("自动翻到正面", flipped.flipped === true, JSON.stringify(flipped.rect));
check("牌面尺寸合理", flipped.rect.w >= 200 && flipped.rect.h > flipped.rect.w, JSON.stringify(flipped.rect));
await shot("front");

/* ③ 点一下 → 飞到最左侧 */
await ev(`document.getElementById('role-reveal').click(); true`);
await sleep(700);
const collapsed = await ev(`(() => {
  const mini = document.getElementById('role-mini');
  const m = mini.getBoundingClientRect();
  const seat3 = document.getElementById('seat-3').getBoundingClientRect();
  return {
    revealHidden: document.getElementById('role-reveal').hidden,
    miniHidden: mini.hidden,
    miniOpacity: getComputedStyle(mini).opacity,
    left: Math.round(m.left), right: Math.round(m.right), top: Math.round(m.top),
    seat3Left: Math.round(seat3.left),
    text: mini.textContent.replace(/\\s+/g, ' ').trim()
  };
})()`);
check("收好后大卡消失", collapsed.revealHidden === true, JSON.stringify(collapsed));
check("小卡停在最左侧", collapsed.miniHidden === false && collapsed.left <= 16, JSON.stringify(collapsed));
check("小卡不压住 3 号座位", collapsed.right < collapsed.seat3Left, `mini.right=${collapsed.right} seat3.left=${collapsed.seat3Left}`);
check("小卡写着身份", /预言家/.test(collapsed.text) && /1\s*号/.test(collapsed.text), collapsed.text);
await shot("mini");

/* ④ 点小卡 → 再看一次 */
await ev(`document.getElementById('role-mini').click(); true`);
await sleep(700);
const again = await ev(`({
  revealShown: !document.getElementById('role-reveal').hidden,
  flipped: document.getElementById('rc-flip').classList.contains('flipped'),
  miniHidden: document.getElementById('role-mini').hidden
})`);
check("点小卡能再看一次", again.revealShown && again.flipped && again.miniHidden, JSON.stringify(again));

/* ⑤ 该做决定时自动让位（不然卡片盖住动作坞，孩子点不到） */
await ev(`void showAsk({ kind: "vote", candidates: [{ id: 2, name: "仓鼠骑士" }] }); true`);
await sleep(700);
const yielded = await ev(`({
  revealHidden: document.getElementById('role-reveal').hidden,
  dockOpen: document.getElementById('dock').classList.contains('show'),
  miniShown: !document.getElementById('role-mini').hidden
})`);
check("动作坞弹出时身份卡已让位", yielded.revealHidden && yielded.dockOpen && yielded.miniShown, JSON.stringify(yielded));

console.log("── 身份卡定点验证 ──");
for (const o of out) console.log(`  ${o.ok ? "✓" : "×"} ${o.label}${o.detail ? `   ${o.detail}` : ""}`);
console.log(`  页面错误 ${errors.length} 条`);
errors.slice(0, 5).forEach((e) => console.log("   × " + String(e).slice(0, 200)));
process.exit(out.every((o) => o.ok) && errors.length === 0 ? 0 : 1);
