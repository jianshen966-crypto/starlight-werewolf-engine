// 无头浏览器把一局真跑完：验证随机发言顺序、小幽灵坞、以及「用自己的声音说」这条新链路。
// 前置：PORT=8891 node src/server.js 已在跑；本脚本自己拉起 Chrome。
// 用法：node test/e2e-play.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";

const PORT = 8891;
const PAGE = `http://127.0.0.1:${PORT}/`;
const CDP_PORT = 9333;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    `--remote-debugging-port=${CDP_PORT}`,
    "--user-data-dir=/tmp/cdp-wolf",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    // 少一个都会让渲染进程崩掉（Inspector.targetCrashed），这是本机实测结论
    "--disable-dev-shm-usage",
    "--no-sandbox",
    "--disable-software-rasterizer",
    "--force-device-scale-factor=1",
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
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});

let seq = 0;
const waiting = new Map();
const consoleErrors = [];
const exceptions = [];

ws.onmessage = (e) => {
  let msg;
  try {
    msg = JSON.parse(typeof e.data === "string" ? e.data : Buffer.from(e.data).toString("utf8"));
  } catch {
    return;
  }
  if (msg.id && waiting.has(msg.id)) {
    waiting.get(msg.id)(msg);
    waiting.delete(msg.id);
    return;
  }
  if (msg.method === "Inspector.targetCrashed") exceptions.push("渲染进程崩溃 targetCrashed");
  if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
    consoleErrors.push(msg.params.args.map((a) => a.value || a.description || "").join(" "));
  }
  if (msg.method === "Runtime.exceptionThrown") {
    exceptions.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
  }
};

function cmd(method, params = {}) {
  const id = ++seq;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const r = await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) return { __err: r.result.exceptionDetails.text };
  return r.result?.result?.value;
}

await cmd("Page.enable");
await cmd("Runtime.enable");
await cmd("Page.navigate", { url: PAGE });
await sleep(2500);

const snap = () =>
  evaluate(`(() => {
    const dock = document.getElementById('dock');
    const body = [...document.querySelectorAll('#dock-body .opt')].map((b) => ({
      text: b.textContent.trim(), disabled: !!b.disabled, primary: b.classList.contains('primary')
    }));
    return {
      dockOpen: dock.classList.contains('show'),
      title: (document.getElementById('dock-title').textContent || '').trim(),
      sub: (document.getElementById('dock-sub').textContent || '').trim(),
      opts: body,
      picks: [...document.querySelectorAll('.seat.pick')].map((e) => e.id),
      ghosts: [...document.querySelectorAll('.seat.ghost')].map((e) => e.id),
      end: !document.getElementById('end-screen').hidden,
      start: !document.getElementById('start-screen').hidden,
      phase: document.getElementById('phase-pill').textContent,
      narration: (document.getElementById('narration').textContent || '').slice(0, 60),
      clip: typeof clipForNextSpeech !== 'undefined' ? !!clipForNextSpeech : 'n/a',
      micClips: window.__micClips || 0,
      micBytes: window.__micBytes || 0,
      mic: typeof canUseMic === 'function' ? canUseMic() : 'n/a'
    };
  })()`);

const clickOpt = (i) => evaluate(`document.querySelectorAll('#dock-body .opt')[${i}].click(); true`);
const clickPick = () => evaluate(`(() => { const el = document.querySelector('.seat.pick'); if (el) { el.click(); return el.id; } return null; })()`);

const shot = async (name) => {
  const r = await cmd("Page.captureScreenshot", { format: "png" });
  if (r.result?.data) fs.writeFileSync(`/tmp/wolf-${name}.png`, Buffer.from(r.result.data, "base64"));
};

const log = [];
const seenTitles = new Set();
let micTested = false;
let steps = 0;
const t0 = Date.now();

// 点开始
for (let i = 0; i < 20; i += 1) {
  const s = await snap();
  if (!s.start) break;
  await evaluate(`document.getElementById('start-btn').click(); true`);
  await sleep(1200);
}

while (Date.now() - t0 < 260000 && steps < 400) {
  steps += 1;
  const s = await snap();
  if (s.__err) { log.push("snapshot 异常：" + s.__err); break; }
  if (s.end) { log.push("★ 到达结算页"); await shot("end"); break; }
  if (s.title && !seenTitles.has(s.title)) { seenTitles.add(s.title); log.push(`坞标题：${s.title}｜${s.sub}`); }
  if (!s.dockOpen && !s.picks.length) { await sleep(700); continue; }

  if (s.dockOpen) {
    // 发言坞 → 第一次走"用我自己的声音"分支
    if (!micTested && /轮到你说啦/.test(s.title) && s.mic === true) {
      const cardIdx = s.opts.findIndex((o) => !o.disabled);
      if (cardIdx >= 0) {
        await clickOpt(cardIdx);
        await sleep(600);
        const s2 = await snap();
        const micIdx = s2.opts.findIndex((o) => /我自己说这句话/.test(o.text) && !o.disabled);
        if (micIdx >= 0) {
          await shot("mic-offer");
          await clickOpt(micIdx);
          await sleep(2200); // 假麦克风录 2 秒
          const s3 = await snap();
          const stopIdx = s3.opts.findIndex((o) => /我说完啦/.test(o.text));
          if (stopIdx >= 0) await clickOpt(stopIdx);
          await sleep(1500);
          const s4 = await snap();
          // clipForNextSpeech 会被下一句播放消费掉，事后看它容易误判成"没录到"；
          // 只用只增不减的计数来判断这次到底录到没有。
          log.push(`麦克风分支：录到 ${s4.micClips} 段声音（${s4.micBytes} 字节）`);
          micTested = true;
          continue;
        }
        log.push("麦克风按钮没出现（canUseMic=" + s.mic + "）");
      }
    }

    const prim = s.opts.findIndex((o) => o.primary && !o.disabled);
    if (prim >= 0) { await clickOpt(prim); await sleep(900); continue; }
    if (s.picks.length) { await clickPick(); await sleep(700); continue; }
    const any = s.opts.findIndex((o) => !o.disabled);
    if (any >= 0) { await clickOpt(any); await sleep(900); continue; }
    await sleep(600);
  } else if (s.picks.length) {
    await clickPick();
    await sleep(700);
  } else {
    await sleep(700);
  }
}

console.log("── 流程日志 ──");
for (const l of log) console.log("  " + l);
console.log("── 页面错误 ──");
console.log(`  console.error ${consoleErrors.length} 条 · 未捕获异常 ${exceptions.length} 条`);
[...consoleErrors, ...exceptions].slice(0, 8).forEach((e) => console.log("   × " + String(e).slice(0, 200)));
console.log(`  用时 ${Math.round((Date.now() - t0) / 1000)}s · 交互 ${steps} 步`);

ws.close();
chrome.kill();
process.exit(consoleErrors.length + exceptions.length === 0 ? 0 : 1);
