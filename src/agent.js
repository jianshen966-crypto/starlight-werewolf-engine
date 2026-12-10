// 角色智能体：目标 + 信念 + 记忆 → 动作。LLM 失败自动降级到规则替身。
import { chatJSON } from "./llm.js";
import { systemPrompt, speakPrompt, votePrompt, nightPrompt, memoryBlock } from "./prompt.js";
import { mockDecision } from "./mock.js";
import { gate, silenceLine } from "./judge.js";
import { snapshot, diffState } from "./delta.js";

export class Agent {
  constructor(player, role, priv) {
    this.player = player;
    this.role = role;
    this.priv = priv;
    this.belief = {}; // id → 0~100 怀疑度
    this.notebook = ""; // L1/L2：第一人称散文记忆，本局可写
    this.impressions = {}; // 名字 → 一句话风格印象（只写风格，绝不写身份）
    this.memoryWrites = 0; // 诊断：成功写入几次
    this.seen = null; // DELTA：上次看到的局面快照
    this.system = systemPrompt(this);
    this.failures = 0;
    this.mockUsed = 0;
  }

  get isWolf() {
    return this.role === "狼人";
  }

  get mateIds() {
    return this.isWolf ? this.priv.teammates.map((t) => t.id) : [];
  }

  suspicionOf(id) {
    return this.belief[id] ?? 30;
  }

  /** 根据信念挑一个最可疑的、可投的人；狼会优先投好人 */
  voteTarget(state, extraExclude = []) {
    const pool = state.players.filter(
      (p) => p.alive && p.id !== this.player.id && !extraExclude.includes(p.id)
    );
    if (!pool.length) return null;
    const scored = pool
      .map((p) => {
        let s = this.suspicionOf(p.id);
        // 狼：往好人身上引，同时避免卖队友
        if (this.isWolf) {
          if (this.mateIds.includes(p.id)) s -= 60;
          else s += 15;
        }
        return { p, s };
      })
      .sort((a, b) => b.s - a.s);
    return scored[0].p.id;
  }

  /** 信念更新：怀疑+、信任-，每轮自然衰减，查验结果硬锁定 */
  applyBelief(suspect = [], clear = []) {
    for (const k of Object.keys(this.belief)) this.belief[k] *= 0.9;
    for (const id of suspect) {
      if (!Number.isFinite(Number(id))) continue;
      const key = Number(id);
      this.belief[key] = Math.min(100, this.suspicionOf(key) + 18);
    }
    for (const id of clear) {
      if (!Number.isFinite(Number(id))) continue;
      const key = Number(id);
      this.belief[key] = Math.max(0, this.suspicionOf(key) - 18);
    }
    for (const c of this.priv.checks || []) {
      this.belief[c.id] = c.isWolf ? 100 : 0;
    }
    // 狼对同伴的怀疑封顶，避免白天卖队友
    if (this.isWolf) {
      for (const id of this.mateIds) {
        this.belief[id] = Math.min(20, this.suspicionOf(id));
      }
    }
  }

  /**
   * 合并模型交上来的「记忆增量」。两道硬约束：
   * ① 印象按名字记、只写说话风格，绝不写身份（身份每局重发，写进去会污染判断）；
   * ② 只收场上还活着的、别人名字，长度封顶。模型写什么都不能直接进 prompt。
   */
  remember(raw, state) {
    const NOTE_BAN = /我的(?:同伴|队友|同伙)|我们(?:两只)?(?:狼|小狼)|我是(?:一只)?(?:小狼|狼人|预言家|女巫)|\bA\.?I\b|人工智能|大模型|语言模型|提示词|系统设定/i;
    // 只禁身份断言；「他说过查了 3 号」这类公开的言论事实可以记，那正是可信度的载体
    const IMP_BAN = /(?:是|就是)(?:一只)?(?:调皮小狼|狼人|好人|预言家|女巫)|我是|我的(?:同伴|队友)|我们俩|狼队|阵营|\bA\.?I\b|大模型|提示词/i;
    let changed = false;

    if (typeof raw?.note === "string") {
      const note = raw.note.trim().replace(/\s+/g, " ").slice(0, 50);
      if (note && !NOTE_BAN.test(note)) {
        this.notebook = [note, this.notebook].filter(Boolean).join(" ").slice(0, 160);
        this.memoryWrites += 1;
        changed = true;
      }
    }

    const imp = raw?.impression;
    if (imp && typeof imp === "object") {
      const name = String(imp.name ?? "").trim();
      const known = state.players.some((p) => p.name === name && p.id !== this.player.id);
      const text = String(imp.text ?? "").trim().replace(/\s+/g, " ").slice(0, 30);
      if (known && text && !IMP_BAN.test(text) && this.impressions[name] !== text) {
        this.impressions[name] = text;
        changed = true;
      }
    }
    return changed;
  }

  async _ask(user, kind, state) {
    try {
      const data = await chatJSON({ system: this.system, user });
      return data;
    } catch (e) {
      this.failures += 1;
      this.mockUsed += 1;
      return { ...mockDecision(this, kind, state), _fallback: e.message };
    }
  }

  /**
   * 动态内容（局面增量 + 私有信息 + 记忆）全走 user 侧。
   * system 一局内逐字节固定 —— DeepSeek 前缀缓存才能整段命中。
   */
  deltaWithMemory(state) {
    const delta = diffState(this.seen, state, this.player.id);
    this.seen = snapshot(state);
    // 私有信息在 system 尾部（每夜才变），不放 user —— user 一开头就变会让缓存全丢
    const mem = memoryBlock(this);
    return mem ? `${delta}\n\n${mem}` : delta;
  }

  async speak(state) {
    const delta = this.deltaWithMemory(state);
    const raw = await this._ask(speakPrompt(this, state, delta), "speak", state);
    // 观察独立于发言：哪怕这句话被闸门拒了，印象仍然有效。
    // P0-2：记忆改走 user 侧的 DELTA，system 保持一局内逐字节固定以命中缓存。
    this.remember(raw, state);
    const action = {
      type: "speak",
      day: state.day,
      speech: String(raw.speech ?? "").trim().slice(0, 60),
      suspect: Array.isArray(raw.suspect) ? raw.suspect : [],
      clear: Array.isArray(raw.clear) ? raw.clear : [],
      reason: raw.reason ?? "",
    };
    let fallback = raw._fallback || null;
    let gated = null;

    // 提交闸门：违规不进入世界。重出一次用规则替身（不再问模型同一道题，
    // 否则同样的措辞会原样再来一遍）；替身仍违规就改成安全沉默句。
    const first = gate(action, state, this);
    if (!first.ok) {
      gated = first.code;
      const mock = mockDecision(this, "speak", state);
      const redo = { ...action, speech: String(mock.speech ?? "").trim() };
      const second = gate(redo, state, this);
      if (second.ok) {
        action.speech = redo.speech;
        action.suspect = mock.suspect || [];
        action.clear = [];
        fallback = fallback || `闸门拦截(${first.code})，已用规则替身重出`;
        gated = `${first.code}→重出`;
      } else {
        action.speech = silenceLine();
        action.suspect = [];
        action.clear = [];
        fallback = fallback || `闸门拦截(${first.code}/${second.code})，改安全沉默句`;
        gated = `${first.code}→${second.code}→沉默`;
      }
    }

    return {
      speech: action.speech,
      suspect: action.suspect,
      clear: action.clear,
      reason: action.reason,
      fallback,
      gated,
    };
  }

  async vote(state) {
    const delta = this.deltaWithMemory(state);
    const raw = await this._ask(votePrompt(this, state, delta), "vote", state);
    const legal = state.players.filter((p) => p.alive && p.id !== this.player.id).map((p) => p.id);
    const action = { type: "vote", day: state.day, target: Number(raw.vote), legal };
    let fallback = raw._fallback || null;
    let gated = null;

    const first = gate(action, state, this);
    if (!first.ok) {
      gated = first.code;
      const mock = mockDecision(this, "vote", state);
      const redo = { ...action, target: Number(mock.vote) };
      const second = gate(redo, state, this);
      action.target = second.ok ? redo.target : (legal[0] ?? null);
      fallback = fallback || `闸门拦截(${first.code})，已改投合法目标`;
      gated = second.ok ? `${first.code}→重出` : `${first.code}→兜底`;
    }

    return { vote: action.target, reason: raw.reason ?? "", fallback, gated };
  }

  async nightAction(state, kind) {
    const raw = await this._ask(nightPrompt(this, state, kind), kind, state);
    const action = { type: "night", day: state.day, kind, target: Number(raw.target) };
    const result = gate(action, state, this);
    if (!result.ok) {
      const mock = mockDecision(this, kind, state);
      return {
        ...mock,
        fallback: raw._fallback || `闸门拦截(${result.code})，用规则替身`,
        gated: result.code,
      };
    }
    return { ...raw, fallback: raw._fallback || null, gated: null };
  }

  refreshSystem() {
    this.system = systemPrompt(this);
  }
}
