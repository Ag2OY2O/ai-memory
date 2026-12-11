/**
 * 自进化 C · 参数自适应机会与幅度（，）
 * 规则：
 * - 距上次微调 14 天获得 1 次机会，上限 1（不囤积、不爆发）
 */

export const PARAM_ADAPT = {
  cooldownDays: 14,
  directMaxRatio: 0.01,
  proposalMaxRatio: 0.03,
  proposalExpiryDays: 14,
  maxOpportunity: 1,
  maxProposal: 1,
} as const;

export interface AdaptState {
  /** 上次微调时间 ISO */
  lastTuneAt: string | null;
  /** 当前可用机会（0 或 1） */
  opportunity: number;
  /** 待审批提案（最多 1 条） */
  proposal: {
    changes: Array<{ key: string; from: number; to: number; ratio: number }>;
    reason: string;
    createdAt: string;
  } | null;
}

export function newAdaptState(): AdaptState {
  return { lastTuneAt: null, opportunity: 1, proposal: null };
}

/** 距上次微调是否满冷却期（无记录=立即可用） */
export function opportunityReady(s: AdaptState, now = new Date()): boolean {
  if (!s.lastTuneAt) return s.opportunity >= 1;
  const t = new Date(s.lastTuneAt).getTime();
  return Number.isFinite(t) && (now.getTime() - t) / 86400000 >= PARAM_ADAPT.cooldownDays;
}

export interface ParamChange { key: string; from: number; to: number }

export type AdaptOutcome =
  | { kind: 'apply'; changes: ParamChange[]; reason: string }
  | { kind: 'proposal'; proposal: NonNullable<AdaptState['proposal']> }
  | { kind: 'reject'; reason: string };

/** 相对变化幅度（防除零：from=0 用绝对差） */
export function changeRatio(from: number, to: number): number {
  if (from === 0) return Math.abs(to);
  return Math.abs((to - from) / from);
}

/**
 * 请求一次微调。返回直接生效 / 转提案 / 拒绝。
 * 一次可改多参数：只要全部 ≤1% 就一起生效；若有任一 >1% 则整批转提案（不混着来）。
 */
export function requestAdapt(
  s: AdaptState,
  changes: ParamChange[],
  reason: string,
  now = new Date(),
): AdaptOutcome {
  if (!changes.length) return { kind: 'reject', reason: '无变更' };
  if (s.proposal) return { kind: 'reject', reason: '已有待审提案（上限 1，与机会不可共存）' };
  if (!opportunityReady(s, now) || s.opportunity < 1) {
    return { kind: 'reject', reason: '机会未就绪（14 天冷却，上限 1）' };
  }

  const ratios = changes.map(c => ({ ...c, ratio: changeRatio(c.from, c.to) }));
  const max = Math.max(...ratios.map(r => r.ratio));
  if (max > PARAM_ADAPT.proposalMaxRatio) {
    return { kind: 'reject', reason: '幅度 >3% 属重设计，须人工逐条论证' };
  }

  if (max <= PARAM_ADAPT.directMaxRatio) {
    return { kind: 'apply', changes, reason };
  }
  // >1% ≤3% → 转提案
  return {
    kind: 'proposal',
    proposal: { changes: ratios, reason, createdAt: now.toISOString() },
  };
}

/** 提案是否过期（14 天不审批自动作废） */
export function proposalExpired(s: AdaptState, now = new Date()): boolean {
  if (!s.proposal) return false;
  const t = new Date(s.proposal.createdAt).getTime();
  return Number.isFinite(t) && (now.getTime() - t) / 86400000 >= PARAM_ADAPT.proposalExpiryDays;
}

/** 消费一次机会（直接生效或提案生成后调用），返回新状态 */
export function consumeOpportunity(
  s: AdaptState,
  outcome: AdaptOutcome,
  now = new Date(),
): AdaptState {
  if (outcome.kind === 'reject') return s;
  const iso = now.toISOString();
  return {
    lastTuneAt: iso,
    opportunity: 0,                       // 机会扣 1，不囤积
    proposal: outcome.kind === 'proposal' ? outcome.proposal : null,
  };
}

/** 审批通过：提案落地，机会仍 0，等下次冷却 */
export function approveProposal(s: AdaptState, now = new Date()): AdaptState {
  if (!s.proposal || proposalExpired(s, now)) return { ...s, proposal: null };
  return { ...s, proposal: null, lastTuneAt: now.toISOString() };
}

/** 作废提案（过期或人工驳回），机会不退还（纪律：机会已扣） */
export function discardProposal(s: AdaptState): AdaptState {
  return { ...s, proposal: null };
}
