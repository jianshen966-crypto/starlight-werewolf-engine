// 角色智能体：目标 + 信念 + 记忆 → 动作。LLM 失败自动降级到规则替身。
import { chatJSON } from "./llm.js";
import { systemPrompt, speakPrompt, votePrompt, nightPrompt } from "./prompt.js";
import { mockDecision } from "./mock.js";

export class Agent {
  constructor(player, role, priv) {
    this.player = player;
    this.role = role;
    this.priv = priv;
    this.belief = {}; // id → 0~100 怀疑度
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

  async speak(state) {
    const raw = await this._ask(speakPrompt(this, state), "speak", state);
    return {
      speech: String(raw.speech ?? "").trim().slice(0, 60),
      suspect: Array.isArray(raw.suspect) ? raw.suspect : [],
      clear: Array.isArray(raw.clear) ? raw.clear : [],
      reason: raw.reason ?? "",
      fallback: raw._fallback || null,
    };
  }

  async vote(state) {
    const raw = await this._ask(votePrompt(this, state), "vote", state);
    let v = Number(raw.vote);
    const legal = state.players.filter((p) => p.alive && p.id !== this.player.id).map((p) => p.id);
    if (!legal.includes(v)) v = this.voteTarget(state);
    return { vote: v, reason: raw.reason ?? "", fallback: raw._fallback || null };
  }

  async nightAction(state, kind) {
    const raw = await this._ask(nightPrompt(this, state, kind), kind, state);
    return { ...raw, fallback: raw._fallback || null };
  }

  refreshSystem() {
    this.system = systemPrompt(this);
  }
}
