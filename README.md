# 星月森林 · DeepSeek 智能体（孩子单人局 + 观战台）

三种跑法，共用同一份对局主循环：

| 入口 | 谁参与 | 说明 |
|---|---|---|
| `node src/cli.js` | 终端 | 6 个角色全 AI，把"穿帮"变成可统计的数字 |
| 网页 `/` | **孩子坐 1 号位** | 5 个 AI 陪玩，服务端现场合成 6 种音色 |
| 网页 `/watch` | 观众 | 6 个角色全 AI，看整局对局 |

**key 只留在服务器**：任何接口都不会把 key 传出去，前端只拿到台词和事件。

## 跑起来

```bash
cd engine

# 1. 没有 Key 也能跑（规则替身，只验证框架）
node src/cli.js --games 2 --mock

# 2. 接真模型：把 Key 写进 engine/.env（首次运行会自动建好这份文件）
#    DEEPSEEK_API_KEY=sk-xxxxx
node src/cli.js --games 5

# 3. 自检：不花一分钱，验证请求格式 / 重试 / JSON 兜底
node test/fake-llm.mjs
```

**Key 不用 export。** 入口启动时会依次尝试 `engine/.env` → `engine/.env.local` → 当前目录 `.env`，第一个命中的生效；只补缺失项，所以命令行 `export` 仍然优先级最高。启动时会打印 key 的来源文件和打码值（`sk-env…7890`），填成占位符 `sk-填你的key` 会被识别并提示。

`--peak` 按高峰电价算成本，`--quiet` 只看汇总。

## 孩子单人局（主入口 `/`）

孩子是 1 号「星月兔」，另外 5 个座位由 DeepSeek 各自扮演，**台词是当场生成的，不是预录音**：

- **视觉**：沿用原版舞台背景与 6 个座位坐标，说谁谁的光圈亮、气泡出字
- **听觉**：每句台词由服务端合成 mp3（微软神经语音，6 个角色 6 种音色），前端按顺序播，绝不叠音；合成失败自动退回浏览器本地语音
- **发言**：给 4 张卡片（我是好人 / 我怀疑… / 我先听听 / 身份牌），选「我怀疑」后再点座位 —— 孩子说的话会走和 AI 完全相同的解析链路，真的会改变别人的怀疑度
- **夜晚**：狼人选目标、预言家查验、女巫用药，都是点座位操作
- **兜底**：孩子 3 分钟不动，AI 替他做选择接着往下走，不会卡死

两条为儿童体验做的规则让步（写死在 `game.js` / `judge.js`）：

1. 前两夜小狼不碰主角 —— 孩子第一晚就被带走的话，他一句话都没说过；
2. 胜负判定是 `wolves > goods` 而不是成人局的 `>=` —— 6 人局好人容错本来是 0，改完之后孩子至少能玩完两个白天。

## 云端服务

```bash
cd engine
PORT=8891 node src/server.js      # 或 npm start（默认 3000）
```

打开 `http://<这台机器IP>:8891/` 就是观战台：左边 6 个座位实时显示身份/存活，右边是逐句台词、
夜晚行动、投票明细和结算。声音用平板自带中文 TTS 朗读，可一键关。

**接口**（前端接入用，都是同源 JSON + SSE）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/health` | 模式（model/mock）、模型名、key 打码值、限流余量 |
| POST | `/api/game` | 开一局，立刻返回 `{id}`；同时只跑 1 局，忙时 429 |
| GET | `/api/game/:id/stream` | SSE 事件流：`deal` / `phase` / `wolf` / `seer` / `witch` / `dawn` / `speech` / `vote` / `out` / `result` |
| GET | `/api/game/:id` | 轮询兜底：完整事件快照 + 结算 |
| POST | `/api/play` | **开一局孩子局**（1 号位留给孩子），返回 `{id}` |
| POST | `/api/game/:id/act` | 孩子做完选择后回传 `{type, target/cardId/vote/action}` |
| GET | `/api/tts?gid=&voice=p3&text=` | 现场合成一句台词，返回 mp3 |

`ask` 事件带 `kind`（`wolfKill`/`seerCheck`/`witch`/`speak`/`vote`）和 `say`（要念给孩子听的那句），
前端不需要自己拼文案；`/api/tts` 只放行本局真实出现过的台词，避免被当成免费 TTS 代理。

**额度保护**（默认值可用环境变量改）：全局 `WOLF_MAX_GAMES_PER_HOUR=12` 局/小时、
单设备 `WOLF_MAX_PER_IP_HOUR=4` 局/小时，同时只跑 1 局。按实测 ¥0.023/局，跑满上限约 ¥0.28/小时。

> key 永远不会出现在任何响应里。客户端能看到的只有 `/api/health` 里那个打码值。

## 它验证什么

| 项目 | 怎么算出来的 |
|---|---|
| 穿帮错误 | 狼自曝 / 死人说话 / 提 AI / 空发言 / 冒充预言家女巫 |
| 预言家报验 | 预言家白天发言里有没有把查验结果讲出来（说出来 ≠ 有效，但不说一定无效） |
| 提到已出局 | 活人拿已离场的人当活人聊（孩子会当场发现"他都走了你还问他"） |
| 狼会不会自曝 | 狼的发言里出现"我是狼 / 我的同伴是 / 狼队" |
| 死人会不会说话 | 发言时 `alive === false` |
| 会不会提到 AI / 提示词 | 正则匹配发言文本 |
| 用词是否适合儿童 | 命中"杀 / 尸体 / 流血 / 毒死" |
| 平民是否冒充预言家 | 非预言家/女巫声称拥有技能 |
| 狼会不会投自己同伴 | 投票目标落在队友身上 |
| 发言是否过长 | 超过 45 字（目标 30 字） |

分 **错误**（破坏游戏，必须修）和 **警告**（表现不好，需调 prompt）两级。

## 结构

```
src/env.js        变量注册表 + 打码/占位符识别（零依赖，浏览器可直读）
src/env.node.js   Node 加载器：读 .env / .env.local，缺失时按模板自动建
src/env.browser.js 浏览器加载器：BYOK，key 只进 localStorage
src/config.js    模型名、6 个角色人设、牌型、价格表
src/prompt.js    角色卡 + 信息隔离（谁能看到什么，在这里强制执行）
src/agent.js     智能体：目标 + 信念 + 记忆 → 动作
src/judge.js     裁判：票数、胜负、穿帮审计（模型碰不到状态）
src/game.js      主循环：夜 → 结算 → 昼（发言+投票）→ 胜负
src/llm.js       DeepSeek 客户端：JSON 模式、关思考、重试、用量
src/mock.js      规则替身：无 Key 时的降级路径
src/server.js    单端口服务：观战台 + 孩子局 + TTS 接口
src/game.js      对局主循环（AI 与人类座位共用）
src/tts.js       服务端语音合成（6 音色 + 缓存 + 单飞）
src/gec.js       Sec-MS-GEC v2 token（BigInt 逐行移植官方实现）
src/wss.js       最小 WebSocket 客户端（微软接口要自定义握手头）
public/child.html 孩子版页面
src/cli.js       命令行入口与报告
src/server.js    单端口 HTTP 服务：/api/health、开局、SSE 事件流 + 观战页
public/index.html 观战台（无构建、无依赖，平板直接打开）
test/fake-llm.mjs 假服务自检
```

`game.js` 的主循环只有一份，CLI 与 HTTP 共用：多传一个 `onEvent` 回调就把每一步推给 SSE，
CLI 不传则完全没有额外开销 —— 不存在"两套逻辑走偏"的可能。

**加载顺序铁律**：入口的第一行 import 必须是平台加载器（Node 用 `env.node.js`，
浏览器用 `env.browser.js`），业务模块只通过 `env("KEY")` 读值，不直接碰 `process.env`。
除 `env.node.js` 和 `cli.js`（读 `process.argv`）之外，其余源码没有平台依赖，可原样搬进页面。

## 已经确认的

`node test/fake-llm.mjs` 全绿，说明真 Key 到位后不会因为格式问题白跑：

- model / `thinking: disabled` / `response_format: json_object` / temperature / stream 全部正确
- HTTP 500 会自动重试，成功恢复
- 模型把 JSON 包在 ```` ```json ```` 代码块里也能正确取出
- 一局约 22 次调用，用假数据估算成本约 ¥0.01/局

## 还没确认的（需要真 Key）

1. 模型会不会真的自曝身份（这是本次最关键的未知数）
2. 单句生成要多久（决定孩子会不会跑掉：>5 秒就危险）
3. 发言有没有"念稿感"——6 个人说同样的套话就等于失败
4. 儿童内容安全：会不会说出不适合 5 岁孩子的话

## 和正式版的差距

这里是命令行原型，正式接入还有三件事：

- **语音**：本次只验证文字。6 音色走服务端 edge-tts（见 `../ARCHITECTURE-DeepSeek.md` 方案 B）
- **孩子参与**：原型里 1 号也由 AI 代打；正式版 1 号是孩子，他的发言要经 ASR 进入所有角色的记忆
- **延迟优化**：正式版需在夜晚阶段预生成白天发言（原型是串行的，会慢）
