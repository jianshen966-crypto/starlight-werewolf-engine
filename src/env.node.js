/**
 * Node 平台加载器：把 .env 灌进 env.js 的注册表。
 *
 * 必须在任何 env() 读取之前 import —— cli.js 的第一行就是它。
 * 规则与旧版一致：
 *   1. 只补缺失项，绝不覆盖已 export 的变量
 *   2. 依次尝试 <engine>/.env、<engine>/.env.local、<cwd>/.env，第一个命中的生效
 *   3. 一份都没有时，按 .env.example 自动建好（每次启动都检查）
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyEnv, envInfo, parseEnvText } from "./env.js";

const ENGINE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CANDIDATES = [
  resolve(ENGINE_DIR, ".env"),
  resolve(ENGINE_DIR, ".env.local"),
  resolve(process.cwd(), ".env"),
];

for (const file of CANDIDATES) {
  if (!existsSync(file)) continue;
  applyEnv(parseEnvText(readFileSync(file, "utf8")));
  envInfo.loaded = file;
  envInfo.source = "文件";
  break;
}

// 一份都没有时，自动按 .env.example 建好 —— 每次启动都会检查，不需要手动跑
if (!envInfo.loaded) {
  envInfo.created = ensureEnvTemplate();
}

/**
 * 没有 .env 时，按 .env.example 自动建一份，省掉「手动复制模板」这一步。
 * 返回新建的文件路径；已存在或模板缺失时返回 null。
 */
export function ensureEnvTemplate() {
  const target = resolve(ENGINE_DIR, ".env");
  const template = resolve(ENGINE_DIR, ".env.example");
  if (existsSync(target) || !existsSync(template)) return null;
  try {
    writeFileSync(target, readFileSync(template, "utf8"), { flag: "wx" });
    return target;
  } catch {
    return null;
  }
}
