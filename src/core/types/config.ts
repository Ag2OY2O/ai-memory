/**
 * ai-memory 配置默认值
 * 所有值都可被 profile 的 cordis config 覆盖，不必改代码。
 */
import { DEFAULT_DECAY_PARAMS } from '../decay/powerlaw.js';
import { DEFAULT_VECTOR_DB_PATH } from '../index/vector-path.js';

export interface AiMemoryConfig {
  /** 记忆根目录（空 = 由用户配置，必填） */
  memoryRoot: string;
  /** 是否自动 git 提交 */
  autoCommit: boolean;
  /** 空目录时是否自动 git init */
  autoInitGit: boolean;

  /** 空闲多久后触发自动蒸馏（分钟，默认 14） */
  idleDistillMinutes: number;
  /** 蒸馏时最多产出多少条候选 */
  distillMaxCandidates: number;

  /** 全局默认衰减参数（各类可覆盖） */
  decay: {
    lambda: number; alpha: number; floorThreshold: number; maxImportance: number;
    /** 全局/项目/user 三层的系数（ user 三件套） */
    globalCoeff: { init: number; lambda: number; alpha: number };
    projectCoeff: { init: number; lambda: number; alpha: number };
    userCoeff: { init: number; lambda: number; alpha: number };
    /** 被动折减双档系数（稿取代旧三挡；单一事实源 = decay/powerlaw.ts RECALL_DECAY_FACTORS，此处仅配置覆盖面。注册表收编时合并 C2 类重复源） */
    recallFactors: { reward: number; punish: number };
  };

  /** 切分 */
  chunk: { maxChars: number; overlapLines: number };

  /** 检索 */
  search: {
    topK: number;
    poolSize: number;
    useVector: boolean;
    useRuleRerank: boolean;
    minVectorScore: number;
  };

  /** 重排 */
  rerank: {
    maxLevel: 'none' | 'rule' | 'vector' | 'cross' | 'llm';
    defaultLevel: 'none' | 'rule' | 'vector' | 'cross' | 'llm';
    allowModelEscalation: boolean;
    approvalThreshold: 'none' | 'rule' | 'vector' | 'cross' | 'llm';
    allowPrivilegeEscalation: boolean;
    escalationTtlMs: number;
    /** 决策档使用哪个模型角色（本地模型可指到本地 role）；默认 decision */
    decisionRole?: string;
  };

  /** 向量 */
  vector: {
    enabled: boolean;
    baseUrl: string;
    apiKey: string;
    model: string;
    /** LanceDB 目录（相对记忆根） */
    dbPath: string;
  };

  /** 心情系统 */
  mood: { enabled: boolean; styleOnly: boolean };

  /** 通道折扣与命中率乘子（/B，注册键） */
  channel: {
    penaltyFactorKeyword: number;
    penaltyFactorHybrid: number;
    penaltyFactorExplicit: number;
    hitRatioFloor: number;
    hitRatioCeil: number;
    /** BM25 查询词按 idf 保留的上限（C，默认 14） */
    queryTopTerms: number;
    /** 多 chunk 惩罚系数（4b-1，默认 0.26） */
    multiChunkBeta: number;
  };
  /** 归一化（D：min-max + rank-based 双实现 + auto 分派） */
  norm: {
    /** 策略：auto（按拥挤度自动分派）/ minmax / rank（手动锁定） */
    strategy: "auto" | "minmax" | "rank";
    /** 拥挤间距阈值：归一化后相邻名次间距小于它算「挤在一起」 */
    crowdedGap: number;
    /** 拥挤段占比阈值：超过它判 min-max 失效，改用 rank */
    crowdedRatio: number;
  };
  /** claimBasis 出生乘子（，象征性起点有序） */
  basis: { statedMult: number; inferredMult: number };
  /** 闪回注入（D） */
  flashback: {
    rateTier: number[];
    window: number[];
    max: number[];
    min: number[];
  };
  /** pending 队列（#1 定） */
  pending: { days: number; sigMult: number; sigSlope: number };
}

export const DEFAULT_CONFIG: AiMemoryConfig = {
  memoryRoot: '',
  autoCommit: true,
  autoInitGit: true,

  idleDistillMinutes: 14,
  distillMaxCandidates: 20,

  decay: {
    lambda: DEFAULT_DECAY_PARAMS.lambda,
    alpha: DEFAULT_DECAY_PARAMS.alpha,
    floorThreshold: DEFAULT_DECAY_PARAMS.floorThreshold,
    maxImportance: DEFAULT_DECAY_PARAMS.maxImportance,
    globalCoeff: { init: 0.88, lambda: 0.76, alpha: 0.92 },
    projectCoeff: { init: 0.86, lambda: 0.92, alpha: 0.94 },
    recallFactors: { reward: 6 / 7, punish: 8 / 7 },
    userCoeff: { init: 0.87, lambda: 0.80, alpha: 0.93 },
  },

  chunk: { maxChars: 2000, overlapLines: 0 },

  search: {
    topK: 8,
    poolSize: 20,
    useVector: true,
    useRuleRerank: true,
    minVectorScore: 0.55,
  },

  rerank: {
    maxLevel: 'cross',
    defaultLevel: 'rule',
    allowModelEscalation: true,
    approvalThreshold: 'cross',
    allowPrivilegeEscalation: true,
    escalationTtlMs: 5 * 60 * 1000,
  },

  vector: {
    enabled: true,
    baseUrl: '',
    apiKey: '',
    model: 'BAAI/bge-m3',
    dbPath: DEFAULT_VECTOR_DB_PATH,
  },

  mood: { enabled: false, styleOnly: true },

  channel: {
    penaltyFactorKeyword: 0.1,
    penaltyFactorHybrid: 0.36,
    penaltyFactorExplicit: 1.0,
    hitRatioFloor: 0.70,
    hitRatioCeil: 1.30,
    queryTopTerms: 14,
    multiChunkBeta: 0.26,
  },
  norm: { strategy: "auto", crowdedGap: 0.02, crowdedRatio: 0.5 },
  basis: { statedMult: 0.95, inferredMult: 0.85 },
  flashback: {
    rateTier: [1, 0.86, 0.68],
    window: [14, 8],
    max: [12, 6],
    min: [6, 3],
  },
  pending: { days: 7, sigMult: 1.5, sigSlope: 4 },
};
