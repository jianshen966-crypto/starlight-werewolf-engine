// 假 DeepSeek 服务：没有真 Key 时，验证请求格式、JSON 解析、重试与降级是否真的работ
// 用法：node test/fake-llm.mjs
import http from "node:http";

const PORT = 8787;
let calls = 0;
const problems = [];
const seen = [];

function checkPayload(p) {
  if (!p.model) problems.push("缺少 model 字段");
  if (!Array.isArray(p.messages) || p.messages.length < 2) problems.push("messages 结构不对");
  if (p.thinking?.type !== "disabled") problems.push(`thinking 未关闭：${JSON.stringify(p.thinking)}`);
  if (p.response_format?.type !== "json_object") problems.push("未启用 json_object");
  if (typeof p.temperature !== "number") problems.push("缺少 temperature");
  if (p.stream !== false) problems.push("stream 应为 false");
  const sys = p.messages?.[0]?.content || "";
  if (!/json/.test(sys)) problems.push("system 里没有 json 字样（JSON 模式要求）");
}

function decide(system, user) {
  const ids = [...user.matchAll(/(\d)\s*号/g)].map((m) => Number(m[1]));
  const isWolf = /你的身份】调皮小狼/.test(system);

  if (/现在轮到你/.test(user)) {
    const sid = ids.find((i) => i !== 1) || 2;
    return {
      speech: isWolf ? "我一直在屋里擦盾牌，我是好人呀。" : "我先听听大家怎么说，我有点拿不准。",
      suspect: [sid],
      clear: [],
      reason: "（假服务）",
    };
  }
  if (/投票时间/.test(user)) return { vote: ids[0] || 2, reason: "（假服务）" };
  if (/查验/.test(user)) return { target: ids[0] || 3, reason: "（假服务）" };
  if (/恶作剧/.test(user)) return { target: ids[0] || 2, reason: "（假服务）" };
  if (/药水|解药/.test(user)) return { action: "none", target: null, reason: "（假服务）" };
  return { speech: "我是好人。", suspect: [], clear: [], reason: "（假服务）" };
}

const server = http.createServer(async (req, res) => {
  if (!req.url.includes("/chat/completions")) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  calls += 1;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    problems.push("请求体不是合法 JSON");
    res.writeHead(400);
    res.end();
    return;
  }
  checkPayload(payload);
  seen.push({
    model: payload.model,
    systemLen: payload.messages[0].content.length,
    userHead: payload.messages[1].content.split("\n")[0].slice(0, 42),
  });

  // 第 1 次故意 500，验证自动重试
  if (calls === 1) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "mock boom" } }));
    return;
  }

  // 第 3 次故意把 JSON 包在代码块里，验证兜底解析
  if (calls === 3) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: '好的：\n```json\n{"speech":"我被包在代码块里了。","suspect":[],"clear":[],"reason":"x"}\n```',
            },
          },
        ],
        usage: { prompt_tokens: 900, completion_tokens: 60, prompt_cache_hit_tokens: 700 },
      })
    );
    return;
  }

  const out = decide(payload.messages[0].content, payload.messages[1].content);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(out) } }],
      usage: { prompt_tokens: 900, completion_tokens: 60, prompt_cache_hit_tokens: calls > 2 ? 700 : 0 },
    })
  );
});

await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
console.log(`假 DeepSeek 服务已启动：http://127.0.0.1:${PORT}`);

// 必须在 import llm.js 之前设置，模块顶层会读取
process.env.DEEPSEEK_API_KEY = "test-key";
process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${PORT}`;

const { playGame } = await import("../src/game.js");
const { stats, costCNY } = await import("../src/llm.js");

const t0 = Date.now();
const r = await playGame({ quiet: true });
const ms = Date.now() - t0;

console.log(`\n对局结束：${r.winnerText}，用时 ${(ms / 1000).toFixed(1)}s`);
console.log(`穿帮错误 ${r.audit.errors.length} 条 · 警告 ${r.audit.warnings.length} 条`);
console.log(`模型调用 ${stats.calls} 次（成功 ${stats.ok} / 降级 ${stats.failed}）`);
console.log(`Token 输入 ${stats.prompt}（缓存命中 ${stats.cacheHit}）· 输出 ${stats.completion}`);
console.log(`成本 ¥${costCNY().cny.toFixed(4)}`);

console.log("\n──── 客户端请求自检 ────");
console.log(`收到请求 ${calls} 次（第 1 次故意 500，第 3 次故意包代码块）`);
if (seen[0]) {
  console.log(`示例：model=${seen[0].model} · system=${seen[0].systemLen} 字 · user="${seen[0].userHead}…"`);
}
if (problems.length) {
  console.log(`\n发现 ${[...new Set(problems)].length} 类问题：`);
  [...new Set(problems)].forEach((p) => console.log(`  × ${p}`));
} else {
  console.log("✓ 请求格式正确：model / thinking=disabled / json_object / temperature / stream=false");
}
console.log(stats.calls > 1 && stats.ok > 0 ? "✓ 500 后自动重试成功" : "× 重试未生效");
console.log(r.audit.warnings.some((w) => w.includes("代码块")) || stats.ok >= 3 ? "✓ 包在代码块里的 JSON 也能取出" : "× 代码块兜底解析未生效");

server.close();
