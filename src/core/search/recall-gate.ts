/**
 * 召回充分性门控（ 定）
 * 纯规则、无模型、无 I/O、fail-open。检索完先自检「够不够」，不够则有界扩检。
 * 四信号（全部可被动观测）：
 */

/** 门控策略版本（改阈值必须升版本） */
export const RECALL_GATE_POLICY = "v1";

/** 门控配置（可覆盖，分场景：会话宽 / 蒸馏严） */
export interface RecallGateConfig {
  /** 启用门控（默认 true；false 时 fail-open 直接交卷） */
  enabled: boolean;
  /** 候选数低于此值 → 该扩池 */
  minCandidates: number;
  /** topScore 低于此值 → 判「无救」，不扩直接交卷 */
  hopelessTopScore: number;
  /** topGap 低于此值 → 头部歧义，提示可能不够 */
  minTopGap: number;
  /** 词覆盖低于此值 → 判跑偏 */
  minWordCoverage: number;
  /** 最多扩检轮数（0~2） */
  maxExpandRounds: number;
  /** 扩检轮 1 的 poolSize */
  expandPool1: number;
  /** 扩检轮 2 的 poolSize */
  expandPool2: number;
  /** 扩检轮原池条目权重（API 重排场景） */
  knownWeight: number;
  /** 扩检轮新池条目权重（0.88，余 0.12 丢弃） */
  newWeight: number;
  /** 扩检轮原池本地重排名次权重（0.14） */
  knownLocalWeight: number;
}

/** 默认值（会话侧宽；蒸馏侧查重可收紧 minCandidates/minTopGap） */
export const DEFAULT_RECALL_GATE: RecallGateConfig = {
  enabled: true,
  minCandidates: 4,
  hopelessTopScore: 0.08,
  minTopGap: 0.02,
  minWordCoverage: 0.5,
  maxExpandRounds: 2,
  expandPool1: 40,
  expandPool2: 80,
  knownWeight: 0.86,
  newWeight: 0.88,
  knownLocalWeight: 0.14,
};

/** 原始信号（由检索结果计算） */
export interface GateSignals {
  candidateCount: number;
  topScore: number;
  topGap: number;
  wordCoverage: number;
}

/** 门控判定结果 */
export interface GateDecision {
  /** 出口：不扩 / 扩一轮 / 扩两轮 / 无救交卷 */
  verdict: "keep" | "expand1" | "expand2" | "hopeless";
  /** 判定理由（人能读懂） */
  reason: string;
  /** 所依据的 policy 版本 */
  policy: string;
  /** 四信号快照 */
  signals: GateSignals;
  /** 建议的 poolSize（扩检时） */
  suggestedPool: number;
}

/** 一条候选（门控只看最小字段） */
export interface GateCandidate {
  score: number;
  /** 该候选命中的查询词 */
  hitWords?: string[];
}

/**
 * 从检索结果计算四信号。
 * @param candidates 候选（已按分数降序）
 * @param totalQueryWords 查询词总数
 */
export function computeSignals(
  candidates: GateCandidate[],
  totalQueryWords: number,
): GateSignals {
  if (!candidates.length) {
    return { candidateCount: 0, topScore: 0, topGap: 0, wordCoverage: 0 };
  }
  const top = candidates[0].score;
  const second = candidates[1]?.score ?? 0;
  const covered = new Set<string>();
  for (const c of candidates) for (const w of c.hitWords ?? []) covered.add(w);
  return {
    candidateCount: candidates.length,
    topScore: top,
    topGap: top - second,
    wordCoverage: totalQueryWords > 0 ? covered.size / totalQueryWords : 0,
  };
}

/**
 * 门控判定（纯规则，fail-open）。
 */
export function evaluateRecall(
  signals: GateSignals,
  cfg: RecallGateConfig = DEFAULT_RECALL_GATE,
  currentPool = 0,
): GateDecision {
  const base = { policy: RECALL_GATE_POLICY, signals };
  // fail-open：规则未启用 → 按现行行为交卷
  if (!cfg.enabled) {
    return { ...base, verdict: "keep", reason: "门控未启用（fail-open）", suggestedPool: currentPool };
  }
  // 无救：topScore 太低，扩池也救不了（不白做两轮）
  if (signals.topScore < cfg.hopelessTopScore) {
    return { ...base, verdict: "hopeless", reason: "topScore " + signals.topScore.toFixed(3) + " < " + cfg.hopelessTopScore + "，扩池也救不了", suggestedPool: currentPool };
  }
  // 够用：候选数、头部区分、词覆盖都达标 → 不扩
  const enough = signals.candidateCount >= cfg.minCandidates
    && signals.topGap >= cfg.minTopGap
    && signals.wordCoverage >= cfg.minWordCoverage;
  if (enough || cfg.maxExpandRounds <= 0) {
    return { ...base, verdict: "keep", reason: enough ? "候选数/头部/覆盖均达标" : "扩检轮数上限为 0", suggestedPool: currentPool };
  }
  // 需要扩检：轮次由 maxExpandRounds 与当前轮决定（这里给轮1，调用方按当前轮推进）
  const needRound2 = signals.candidateCount < cfg.minCandidates / 2
    || signals.wordCoverage < cfg.minWordCoverage / 2;
  if (needRound2 && cfg.maxExpandRounds >= 2) {
    return { ...base, verdict: "expand2", reason: "候选/覆盖严重不足，扩两轮", suggestedPool: cfg.expandPool2 };
  }
  return { ...base, verdict: "expand1", reason: "候选/头部/覆盖有缺口，扩一轮", suggestedPool: cfg.expandPool1 };
}

/** RRF 分数（标准化名次融合，天然消解尺度差异、免除零） */
export function rrfScore(rank: number): number {
  return 1 / (60 + rank);
}

/**
 * 扩检轮排名融合（加权 RRF， 定）。
 * - 第 0 轮用 API 重排：原池条目 = 0.86×RRF(API名次) + 0.14×RRF(本地名次)；
 * 新池条目 = 0.88×RRF(本地名次)（0.12 丢弃=无历史背书）
 * - 第 0 轮本就本地重排：退化为统一本地名次排序（不做加权）
 * @param known 原池条目（带 API 名次与本地名次）
 * @param fresh 新池条目（只有本地名次）
 * @param apiRerankPhase0 第 0 轮是否用了 API 重排
 */
export function fuseExpansion(
  known: Array<{ id: string; apiRank?: number; localRank: number }>,
  fresh: Array<{ id: string; localRank: number }>,
  apiRerankPhase0: boolean,
  cfg: RecallGateConfig = DEFAULT_RECALL_GATE,
): Array<{ id: string; score: number }> {
  if (!apiRerankPhase0) {
    // 同信号源：统一本地名次，不加权
    return [...known, ...fresh]
      .map(x => ({ id: x.id, score: rrfScore(x.localRank) }))
      .sort((a, b) => b.score - a.score);
  }
  const out: Array<{ id: string; score: number }> = [];
  for (const k of known) {
    const api = k.apiRank !== undefined ? cfg.knownWeight * rrfScore(k.apiRank) : 0;
    const local = cfg.knownLocalWeight * rrfScore(k.localRank);
    out.push({ id: k.id, score: api + local });
  }
  for (const f of fresh) {
    out.push({ id: f.id, score: cfg.newWeight * rrfScore(f.localRank) });
  }
  return out.sort((a, b) => b.score - a.score);
}