// 僵尸局回收回归：验证"关掉就停、随时能重开"。
// 自己起一个服务（独立端口 + 假模型地址，不花钱、不联网），跑完自动杀掉。
// 用法：node test/stale-lock.mjs
import { spawn } from "node:child_process";
import { request } from "node:http";
import { fileURLToPath } from "node:url";

const PORT = 8893;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const NO_VIEWER = 2500;
const LEAVE_GRACE = 800; // 只在"还有别的观众"时才生效；没有观众时 leave 是立刻停
const PING_MISS = 1800;
const TAKEOVER = 1200;

const server = spawn(process.execPath, ["src/server.js"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  env: {
    ...process.env,
    PORT: String(PORT),
    // 模型地址指向一个必然连不上的端口：所有调用立刻失败 → 走规则替身，零成本
    DEEPSEEK_BASE_URL: "http://127.0.0.1:9",
    WOLF_ASK_TIMEOUT_MS: "600000", // 别让 AI 的兜底抢在判定前面把局演完
    WOLF_NO_VIEWER_MS: String(NO_VIEWER),
    WOLF_LEAVE_GRACE_MS: String(LEAVE_GRACE),
    WOLF_PING_MISS_MS: String(PING_MISS),
    WOLF_TAKEOVER_AFTER_MS: String(TAKEOVER),
    WOLF_REAP_INTERVAL_MS: "200",
  },
  stdio: "ignore",
});
process.on("exit", () => { try { server.kill(); } catch {} });

async function waitUp() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return r.json();
    } catch {}
    await sleep(250);
  }
  throw new Error("服务没起来");
}
const health = await waitUp();

const play = async () => {
  const r = await fetch(`${BASE}/api/play`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seat: 1 }),
  });
  return { status: r.status, body: await r.json() };
};
const leave = (id) => fetch(`${BASE}/api/game/${id}/leave`, { method: "POST" });
const ping = (id) => fetch(`${BASE}/api/game/${id}/ping`, { method: "POST" });

/** 模拟一个真的页面：开着 SSE 不关（服务端据此认为"有人在看"） */
function openStream(id) {
  const req = request(`${BASE}/api/game/${id}/stream`, { headers: { Accept: "text/event-stream" } });
  req.on("error", () => {});
  req.end();
  return req;
}

const out = [];
const check = (label, ok, detail = "") => out.push({ label, ok, detail });

/* ① 开局占锁 → 立刻再开一局应被拦（双击开始不能把自己掐死） */
const first = await play();
check("第一局开起来了", first.status === 201 && !!first.body.id, JSON.stringify(first.body));
const second = await play();
check("刚开局的 4 秒内不会被自己接管", second.status === 429 && second.body.error === "busy", JSON.stringify(second.body));

/* ② 有活观众时，即使过了接管窗口也不许抢 */
const stream = openStream(first.body.id);
await sleep(1600); // > TAKEOVER，低于 NO_VIEWER
const third = await play();
check("有人看着的局不许被抢", third.status === 429, JSON.stringify(third.body));

/* ③ 关页信标 → 立刻停（不等宽限期、不等心跳） */
stream.destroy();
await leave(first.body.id);
const t0 = Date.now();
const fourth = await play();
const cost = Date.now() - t0;
check("关页后立刻能开新局", fourth.status === 201, `${cost}ms ${JSON.stringify(fourth.body)}`);

/* ④ 心跳断掉（页面被挂起/被杀，信标没发出来）→ 锁自动放开 */
const stream2 = openStream(fourth.body.id);
await ping(fourth.body.id);
await sleep(PING_MISS + 600);
stream2.destroy();
const fifth = await play();
check("心跳断掉后锁自动放开", fifth.status === 201, JSON.stringify(fifth.body));

/* ⑤ 没人看（连心跳都没有）→ 过了 NO_VIEWER 也放开 */
const beforeNoViewer = await play();
check("先占一局（无人观看）", beforeNoViewer.status === 429 || beforeNoViewer.status === 201, String(beforeNoViewer.status));
await sleep(NO_VIEWER + 900);
const sixth = await play();
check("没人看 N 秒后锁放开", sixth.status === 201, JSON.stringify(sixth.body));

/* ⑥ 判死的那局不能顺手把新局的锁抹掉（finally 里必须按 id 判断） */
await sleep(1200);
const h = await fetch(`${BASE}/api/health`).then((r) => r.json());
check("面板显示正在跑的是最新那局", h.running === sixth.body.id, `running=${h.running} expect=${sixth.body.id}`);
check("引擎实例指纹可查", !!(h.instance && h.instance.pid), JSON.stringify(h.instance));

await leave(sixth.body.id);
console.log("── 僵尸局回收回归 ──");
for (const o of out) console.log(`  ${o.ok ? "✓" : "×"} ${o.label}${o.detail ? `   ${o.detail}` : ""}`);
console.log(`  启动模式：${health.mode}（本测试用假模型地址，不产生费用）`);
const failed = out.filter((o) => !o.ok).length;
server.kill();
process.exit(failed ? 1 : 0);
