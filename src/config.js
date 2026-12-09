// 全局配置：模型、角色、牌型、价格
// 注意：这些是「启动时快照」，平台加载器（env.node.js / env.browser.js）要更早 import
import { env } from "./env.js";

export const CONFIG = {
  model: env("DEEPSEEK_MODEL", "deepseek-flash"),
  // deepseek-chat / deepseek-reasoner 已于 2026-07-24 停用，别再用旧名
  temperature: Number(env("WOLF_TEMPERATURE", "0.9")),
  maxOutputTokens: 220,
  // 每百万 token 的美元单价（flash 低谷时段）。用 --peak 可切成高峰价
  price: { inMiss: 0.15, inHit: 0.003, out: 0.6 },
  pricePeak: { inMiss: 0.3, inHit: 0.006, out: 1.2 },
};

// 6 个角色。persona 会写进每个角色的固定前缀，决定它的说话方式
export const PLAYERS = [
  { id: 1, name: "星月兔", persona: "说话软软的，有点胆小但很真诚，爱说「我们一起」" },
  { id: 2, name: "仓鼠骑士", persona: "很精神，爱拍胸脯，总说自己昨晚在擦盾牌" },
  { id: 3, name: "斗笠鼠侠", persona: "话少，爱说「在下」，喜欢讲证据和顺序" },
  { id: 4, name: "卫衣河马", persona: "憨厚慢性子，容易迷糊，爱提热牛奶" },
  { id: 5, name: "耳机毛球", persona: "爱犯困，说话懒懒的，但耳朵很灵" },
  { id: 6, name: "武士柴犬", persona: "故作威严，其实容易紧张，反差萌" },
];

// 儿童版牌型：2 狼 + 预言家 + 女巫 + 2 民
export const ROLES = ["狼人", "狼人", "预言家", "女巫", "平民", "平民"];

export const ROLE_LABEL = {
  狼人: "调皮小狼",
  预言家: "预言家",
  女巫: "女巫",
  平民: "平民",
};
