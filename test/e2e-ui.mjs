// 前端定点验证（不跑整局）：麦克风能力探测、小幽灵发言坞、「用自己的声音说」这条链路。
// 前置：PORT=8891 node src/server.js 已在跑。
// 用法：node test/e2e-ui.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";

const PORT = 8891;
const PAGE = `http://127.0.0.1:${PORT}/`;
const CDP_PORT = 9336;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    `--remote-debugging-port=${CDP_PORT}`,
    "--user-data-dir=/tmp/cdp-wolf-ui",
    "--no-first-run",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-sandbox",
    "--disable-software-rasterizer",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    "--window-size=900,1200",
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
  if (r.result?.data) fs.writeFileSync(`/tmp/wolf-ui-${name}.png`, Buffer.from(r.result.data, "base64"));
};

await cmd("Page.enable");
await cmd("Runtime.enable");
await cmd("Page.navigate", { url: PAGE });
await sleep(2200);

// 把首屏遮罩关掉，截图才能看到真正的动作坞（不然 z-index 60 会盖住 z-index 40 的坞）
await ev(`document.getElementById('start-screen').hidden = true; true`);

const out = [];
const check = (label, ok, detail = "") => out.push({ label, ok, detail });

// ① 麦克风真实能力：假设备能不能录出字节
const rec = await ev(`(async () => {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    const r = new MediaRecorder(s);
    const ch = [];
    r.ondataavailable = (e) => { if (e.data && e.data.size) ch.push(e.data); };
    const stopped = new Promise((res) => { r.onstop = res; });
    r.start();
    await new Promise((res) => setTimeout(res, 1500));
    r.stop();
    await stopped;
    s.getTracks().forEach((t) => t.stop());
    return { mime: r.mimeType, chunks: ch.length, bytes: ch.reduce((n, b) => n + b.size, 0) };
  } catch (e) { return { error: String(e && e.message || e) }; }
})()`);
check("麦克风可录", rec && rec.bytes > 1200, JSON.stringify(rec));

// ② 小幽灵发言坞
await ev(`void showAsk({ kind: "speak", ghost: true, say: "小幽灵说一句",
  cards: [{ id: "good", label: "我是好人" }, { id: "suspect", label: "我怀疑……", needsSeat: true, seats: [{ id: 2, name: "仓鼠骑士" }] }] }); true`);
await sleep(400);
const ghostDock = await ev(`({
  title: document.getElementById('dock-title').textContent,
  sub: document.getElementById('dock-sub').textContent,
  open: document.getElementById('dock').classList.contains('show'),
  opts: [...document.querySelectorAll('#dock-body .opt')].map((b) => b.textContent.trim())
})`);
check("小幽灵坞标题", /小幽灵/.test(ghostDock.title), JSON.stringify(ghostDock));
check("小幽灵坞有卡片", ghostDock.opts.length >= 2, ghostDock.opts.join(" / "));
await shot("ghost");

// ③ 普通发言：麦克风必须是坞里第一个按钮（不能再藏在"先选一句台词"后面）
await ev(`void showAsk({ kind: "speak", ghost: false, cards: [{ id: "good", label: "我是好人" }, { id: "wait", label: "先听听大家" }] }); true`);
await sleep(300);
const speakDock = await ev(`({
  sub: document.getElementById('dock-sub').textContent,
  opts: [...document.querySelectorAll('#dock-body .opt')].map((b) => ({ t: b.textContent.trim(), hero: b.classList.contains('hero') }))
})`);
check("发言坞第一个按钮是麦克风", speakDock.opts.length > 0 && /我自己说这句话/.test(speakDock.opts[0].t), JSON.stringify(speakDock.opts));
check("麦克风是主入口样式", speakDock.opts[0] && speakDock.opts[0].hero === true, JSON.stringify(speakDock.opts[0]));
await shot("speak-hero");

// ③b 选一句台词 → 确认步里也要有"用自己的声音说"
await ev(`document.querySelectorAll('#dock-body .opt')[1].click(); true`);
await sleep(300);
const confirmDock = await ev(`({
  sub: document.getElementById('dock-sub').textContent,
  opts: [...document.querySelectorAll('#dock-body .opt')].map((b) => b.textContent.trim())
})`);
check("确认步出现麦克风按钮", confirmDock.opts.some((t) => /用我的声音说|我自己说这句话/.test(t)), confirmDock.opts.join(" / "));
await shot("confirm");

// ④ 从主入口录音 → 回听确认 → 提交 → 播放队列真的用了孩子的声音
await ev(`window.__clips = 0; const _p = window.playClip; window.playClip = (u) => { window.__clips++; return _p(u); }; true`);
// 重新弹一次发言坞，直接点第一个按钮（.opt.mic 主入口），不先选台词
await ev(`void showAsk({ kind: "speak", ghost: false, cards: [{ id: "good", label: "我是好人" }, { id: "wait", label: "先听听大家" }] }); true`);
await sleep(300);
await ev(`document.querySelector('#dock-body .opt.mic').click(); true`);
await sleep(700);
const recState = await ev(`({
  title: document.getElementById('dock-title').textContent,
  opts: [...document.querySelectorAll('#dock-body .opt')].map((b) => b.textContent.trim()),
  live: !!document.querySelector('#dock-body .opt.rec-live')
})`);
check("录制中显示「正在听你说」", recState.live === true && /正在听/.test(recState.title), JSON.stringify(recState.opts));
await shot("recording");

const stopIdx = await ev(`[...document.querySelectorAll('#dock-body .opt')].findIndex((b) => /我说完啦/.test(b.textContent))`);
if (stopIdx >= 0) await ev(`document.querySelectorAll('#dock-body .opt')[${stopIdx}].click(); true`);
await sleep(900);
const confirmClipState = await ev(`({
  title: document.getElementById('dock-title').textContent,
  opts: [...document.querySelectorAll('#dock-body .opt')].map((b) => b.textContent.trim())
})`);
check("录完会先让他回听", /听听|没录到/.test(confirmClipState.title), JSON.stringify(confirmClipState));

const keepIdx = await ev(`[...document.querySelectorAll('#dock-body .opt')].findIndex((b) => /就这样说/.test(b.textContent))`);
if (keepIdx >= 0) await ev(`document.querySelectorAll('#dock-body .opt')[${keepIdx}].click(); true`);
await sleep(400);
const afterRec = await ev(`({ clip: !!clipForNextSpeech, bytes: window.__micBytes || 0 })`);
check("录到孩子的声音（确认后保留）", afterRec.clip === true, JSON.stringify(afterRec));

await ev(`enqueue({ kind: "say", text: "我的台词", seat: 1, clip: clipForNextSpeech }); clipForNextSpeech = null; true`);
await sleep(2500);
const played = await ev(`({ clips: window.__clips, talkSeat: !!document.querySelector('.seat.talk') })`);
check("播放队列走 clip 分支", played.clips >= 1, JSON.stringify(played));

// ⑤ 老 iPad 兜底：没有 MediaRecorder 时必须能用 AudioContext 采出 WAV
const wav = await ev(`(async () => {
  try {
    const h = await recordByAudioContext(1500);
    const b = await h.done;
    const head = await b.slice(0, 4).text();
    return { type: b.type, bytes: b.size, head };
  } catch (e) { return { error: String(e && e.message || e) }; }
})()`);
check("无 MediaRecorder 也能录（WAV）", wav && wav.bytes > 1200 && wav.head === "RIFF", JSON.stringify(wav));

// ⑥ 上一局没人在看时，点开始应该自己重试成功，而不是卡住不动（就是截图里那个问题）
const busy = await fetch(`http://127.0.0.1:${PORT}/api/play`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ seat: 1 }),
});
const busyBody = await busy.json();
check("先占住一局（制造 busy）", busy.status === 201, String(busy.status));
await ev(`document.getElementById('start-screen').hidden = false; document.getElementById('start-btn').disabled = false; true`);
await ev(`document.getElementById('start-btn').click(); true`);
let recovered = null;
for (let i = 0; i < 40; i += 1) {
  await sleep(500);
  const s = await ev(`({ gid: GID, hidden: document.getElementById('start-screen').hidden, status: document.getElementById('start-status').textContent })`);
  if (s && s.gid && s.hidden) { recovered = s; break; }
  if (s && /半分钟/.test(s.status || "")) { recovered = s; break; }
}
check(
  "被抓着的锁会自己让开（自动重试）",
  !!(recovered && recovered.gid && recovered.hidden),
  JSON.stringify(recovered)
);
if (recovered && recovered.gid) await fetch(`http://127.0.0.1:${PORT}/api/game/${recovered.gid}/leave`, { method: "POST" });
await fetch(`http://127.0.0.1:${PORT}/api/game/${busyBody.id}/leave`, { method: "POST" });

console.log("── 前端定点验证 ──");
for (const o of out) console.log(`  ${o.ok ? "✓" : "×"} ${o.label}${o.detail ? `   ${o.detail}` : ""}`);
console.log(`  页面错误 ${errors.length} 条`);
errors.slice(0, 5).forEach((e) => console.log("   × " + String(e).slice(0, 200)));

ws.close();
chrome.kill();
process.exit(out.every((o) => o.ok) && errors.length === 0 ? 0 : 1);
