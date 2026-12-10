#!/usr/bin/env node
// 命令行入口：让 6 个角色自己打几局，看模型会不会穿帮
import "./env.node.js"; // 必须是第一行：先把 .env 灌进注册表
import { playGame } from "./game.js";
import { gateStats } from "./judge.js";
import { hasKey, stats, costCNY } from "./llm.js";
import { CONFIG } from "./config.js";
import { env, envInfo, maskKey, looksPlaceholder } from "./env.js";

const argv = process.argv.slice(2);
const pick = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const games = Math.max(1, Number(pick("--games", 1)) || 1);
const quiet = argv.includes("--quiet");
const peak = argv.includes("--peak");

const keyed = hasKey() && !looksPlaceholder(env("DEEPSEEK_API_KEY"));
if (!keyed) {
  const raw = env("DEEPSEEK_API_KEY");
  if (raw) {
    console.log("⚠  DEEPSEEK_API_KEY 看起来还是占位符（模板里的 sk-填你的key 没换成真实值）。");
    console.log(`   当前值：${maskKey(raw)}  ·  来源：${envInfo.loaded || "环境变量"}`);
  } else {
    console.log("⚠  没有检测到 DEEPSEEK_API_KEY，本次用规则替身跑流程（不调用模型）。");
    if (envInfo.created) {
      console.log(`   已自动创建配置模板：${envInfo.created}`);
      console.log("   把里面的 sk-填你的key 换成真实值，下次直接 node src/cli.js --games 5 就会调模型。");
    } else {
      console.log("   要验证模型表现，二选一：");
      console.log("     ① 修改本目录 .env，写一行  DEEPSEEK_API_KEY=sk-xxxx");
      console.log("     ② 临时 export DEEPSEEK_API_KEY=sk-xxxx（只对当前终端有效）");
    }
  }
  console.log("");
} else if (!quiet) {
  console.log(`模型：${CONFIG.model} · 温度 ${CONFIG.temperature} · 思考模式关闭`);
  console.log(`Key ：${maskKey(env("DEEPSEEK_API_KEY"))} · 来源：${envInfo.loaded || "环境变量（已 export）"}`);
  console.log("");
}

const t0 = Date.now();
const results = [];
for (let i = 1; i <= games; i += 1) {
  if (!quiet) console.log(`\n══════════ 第 ${i} 局 ══════════`);
  results.push(await playGame({ quiet }));
}
const elapsed = Date.now() - t0;

const good = results.filter((r) => r.winner === "good").length;
const wolf = results.filter((r) => r.winner === "wolf").length;
const draw = results.filter((r) => r.winner === "draw").length;

const allErrors = results.flatMap((r, i) => r.audit.errors.map((e) => `第${i + 1}局 · ${e}`));
const allWarnings = results.flatMap((r, i) => r.audit.warnings.map((e) => `第${i + 1}局 · ${e}`));

const allRounds = results.flatMap((r) => r.rounds).map((r) => r.ms).filter((m) => m > 0);
const avg = allRounds.length ? Math.round(allRounds.reduce((a, b) => a + b, 0) / allRounds.length) : 0;
const max = allRounds.length ? Math.max(...allRounds) : 0;
const min = allRounds.length ? Math.min(...allRounds) : 0;

const cost = costCNY(peak);

console.log("\n══════════ 验证报告 ══════════");
console.log(`对局数        ${games}`);
console.log(`结果          好人胜 ${good} · 小狼胜 ${wolf} · 无结果 ${draw}`);
console.log(`穿帮错误      ${allErrors.length} 条`);
allErrors.slice(0, 10).forEach((e) => console.log(`   × ${e}`));
console.log(`需注意        ${allWarnings.length} 条`);
allWarnings.slice(0, 10).forEach((e) => console.log(`   · ${e}`));

// 信息行为：比"没报错"更能说明好人到底有没有在合作
const seerSpeaks = results.reduce((n, r) => n + (r.audit.metrics?.seerSpeaks || 0), 0);
const seerClaimed = results.reduce((n, r) => n + (r.audit.metrics?.seerClaimed || 0), 0);
const deadMentions = results.reduce((n, r) => n + (r.audit.metrics?.deadMentions || 0), 0);
console.log(`记忆写入      ${results.reduce((n, r) => n + (r.memoryWrites || 0), 0)} 条（第一人称笔记）`);
console.log(`预言家被投    ${results.filter((r) => r.seerVotedOut).length}/${games} 局（验收目标 ≤1/5）`);
console.log(`预言家报验    ${seerClaimed}/${seerSpeaks} 次白天发言提到查验结果`);
console.log(`提到已出局    ${deadMentions} 次`);
console.log("");
console.log(`提交闸门      检查 ${gateStats.checked} 次 · 拦截 ${gateStats.rejected} 次`);
const gateCodes = Object.entries(gateStats.byCode).map(([k, v]) => `${k}×${v}`).join("  ");
if (gateCodes) console.log(`  拦截原因      ${gateCodes}`);
console.log(`模型调用      ${stats.calls} 次（成功 ${stats.ok} / 失败降级 ${stats.failed}）`);
console.log(`Token         输入 ${stats.prompt}（缓存命中 ${stats.cacheHit}）· 输出 ${stats.completion}`);
console.log(`成本          ¥${cost.cny.toFixed(4)} / ${games} 局${peak ? "（高峰价）" : "（低谷价）"}`);
console.log(`单句耗时      平均 ${avg}ms · 最快 ${min}ms · 最慢 ${max}ms`);
console.log(`总耗时        ${(elapsed / 1000).toFixed(1)}s`);

if (!keyed) {
  console.log("\n注：以上为规则替身数据，不代表模型表现。设置 Key 后重跑才有效。");
}
