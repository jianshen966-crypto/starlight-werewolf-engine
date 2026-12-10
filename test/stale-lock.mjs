// 僵尸局回收回归：验证"同时只跑一局"的锁不会因为丢客户端而永久卡住。
// 自己起一个服务（独立端口 + 假模型地址，不花钱、不联网），跑完自动杀掉。
// 用法：node test/stale-lock.mjs
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const PORT = 8893;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ["src/server.js"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  env: {
    ...process.env,
    PORT: String(PORT),
    // 模型地址指向一个必然连不上的端口：所有调用立刻失败 → 走规则替身，零成本
    DEEPSEEK_BASE_URL: "http://127.0.0.1:9",
    WOLF_ASK_TIMEOUT_MS: "600000",
    WOLF_NO_VIEWER_MS: "2500",
    WOLF_LEAVE_GRACE_MS: "800",
    WOLF_REAP_INTERVAL_MS: "400",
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

const out = [];
const check = (label, ok, detail = "") => out.push({ label, ok, detail });

/* ① 开局占锁 → 立刻再开一局应被拦 */
const first = await play();
check("第一局开起来了", first.status === 201 && !!first.body.id, JSON.stringify(first.body));
const second = await play();
check("占着锁时第二局被拦", second.status === 429 && second.body.error === "busy", JSON.stringify(second.body));

/* ② 没有 SSE 连上来 → 超过 NO_VIEWER_MS 后锁自动释放 */
await sleep(2500 + 1200);
const third = await play();
check("没人看 2.5 秒后锁已释放", third.status === 201, JSON.stringify(third.body));

/* ③ 第三局跑起来后立刻再开 → 又该被拦（说明锁是真的重新拿到了） */
const fourth = await play();
check("新局重新占住了锁", fourth.status === 429, JSON.stringify(fourth.body));

/* ④ leave 信标：页面关掉，宽限期一过就放锁 */
const leaveRes = await fetch(`${BASE}/api/game/${third.body.id}/leave`, { method: "POST" });
check("leave 信标被接收", leaveRes.status === 200, String(leaveRes.status));
await sleep(800 + 1200);
const fifth = await play();
check("关页后宽限期一过锁就放开", fifth.status === 201, JSON.stringify(fifth.body));

/* ⑤ 判死的那局不能顺手把新局的锁抹掉（finally 里必须按 id 判断） */
await sleep(1500);
const h = await fetch(`${BASE}/api/health`).then((r) => r.json());
check("面板显示正在跑的是最新那局", h.running === fifth.body.id, `running=${h.running} expect=${fifth.body.id}`);

console.log("── 僵尸局回收回归 ──");
for (const o of out) console.log(`  ${o.ok ? "✓" : "×"} ${o.label}${o.detail ? `   ${o.detail}` : ""}`);
console.log(`  启动模式：${health.mode}（本测试用假模型地址，不产生费用）`);
const failed = out.filter((o) => !o.ok).length;
server.kill();
process.exit(failed ? 1 : 0);
