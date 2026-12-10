// 不可信文本净化：玩家说的话会被塞进别的角色 prompt，不能让它伪造结构。
// 移植自 Arena-Agents app/agents/sanitize.py（35 行），只做数据层防护，不改游戏逻辑。
// 防四类伪装：记录头 #12 [、章节头【状态板】、XML/数据块标签、主持人/system 说话人前缀。
const CONTINUATION = "    ┆ ";
const BLOCK_TAG = /<\s*\/?\s*(?:player_speech|untrusted_data|system|assistant|tool)\b[^>]*>/gi;
const SECTION = /【\s*(状态板|我的记忆|我最近的行动|可见历史|本次唤醒|新动态)\s*】/g;
const RECORD = /^(\s*)(#\d+\s*\[)/gm;
const ROLE_PREFIX = /^(\s*)(主持人|系统|system|assistant|moderator)(\s*[（(:：])/gim;

export function neutralize(text) {
  let cleaned = String(text ?? "").replace(BLOCK_TAG, "");
  cleaned = cleaned.replace(SECTION, (_, name) => `［${name}］`);
  const lines = cleaned.replace(/\r\n?/g, "\n").split("\n");
  return lines
    .map((line, i) => {
      let out = line.replace(RECORD, (_, space, head) => space + "＃" + head.slice(1));
      out = out.replace(ROLE_PREFIX, (_, space, role, tail) => space + role + "\u200b" + tail);
      return i === 0 ? out : CONTINUATION + out;
    })
    .join("\n");
}
