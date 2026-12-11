/**
 * writer 批次 · stage.json lease/断点态（ 第7阶段，）
 * stage.json = lease + 断点态；孤儿目录下次触发回收（memu#2 快照纪律）。
 * 目的：蒸馏流水线崩在半路时，下次触发能从断点续跑，而不是重来或留一堆残骸。
 * 本模块是纯逻辑：结构定义 + lease 有效性判定 + 孤儿判定 + 断点续跑：跳过已完成项。
 * 文件 IO / 目录事务留给接线层（不可逆操作需批准）。
 */

/** 流水线阶段（ 的 9 阶段，断点以阶段为粒度） */
export type StagePhase =
  | 'trigger' | 'directory' | 'segment' | 'budget' | 'fusion'
  | 'edit' | 'trial' | 'remember' | 'audit' | 'done';

export const STAGE_PHASES: StagePhase[] = [
  'trigger', 'directory', 'segment', 'budget', 'fusion', 'edit', 'trial', 'remember', 'audit', 'done',
];

/** lease：独占运行租约（防两个会话同时续同一个断点） */
export interface StageLease {
  /** 拥有者会话 id */
  sessionId: string;
  /** 取得租约时间 ISO */
  acquiredAt: string;
  /** 租约过期时间 ISO（超时可抢） */
  expiresAt: string;
  /** 心跳时间 ISO（长时间运行需续租） */
  heartbeatAt: string;
}

/** stage.json 结构 */
export interface StageFile {
  version: 1;
  /** 临时目录 = session id（ 第1阶段） */
  sessionId: string;
  /** 当前阶段 */
  phase: StagePhase;
  /** 已完成阶段（续跑时跳过） */
  completed: StagePhase[];
  /** 独占租约 */
  lease: StageLease | null;
  /** 创建时间 ISO */
  createdAt: string;
  /** 最后更新 ISO */
  updatedAt: string;
}

/** 默认租约时长（毫秒，可配） */
export const DEFAULT_LEASE_MS = 30 * 60 * 1000; // 30 分钟

/** 新建 stage.json（初始 phase=trigger，无租约） */
export function newStage(sessionId: string, now = new Date()): StageFile {
  const iso = now.toISOString();
  return {
    version: 1, sessionId, phase: 'trigger', completed: [],
    lease: null, createdAt: iso, updatedAt: iso,
  };
}

/** 取得租约（纯函数，返回新的 stage；已有有效租约且非自己则拒绝） */
export function acquireLease(
  stage: StageFile,
  sessionId: string,
  now = new Date(),
  leaseMs = DEFAULT_LEASE_MS,
): { ok: boolean; stage: StageFile; reason?: string } {
  if (stage.lease && !isLeaseExpired(stage.lease, now) && stage.lease.sessionId !== sessionId) {
    return { ok: false, stage, reason: '租约由 ' + stage.lease.sessionId + ' 持有，未过期' };
  }
  const iso = now.toISOString();
  return {
    ok: true,
    stage: {
      ...stage,
      lease: {
        sessionId, acquiredAt: iso,
        expiresAt: new Date(now.getTime() + leaseMs).toISOString(),
        heartbeatAt: iso,
      },
      updatedAt: iso,
    },
  };
}

/** 租约是否过期（expiresAt 过了即失效，可抢） */
export function isLeaseExpired(lease: StageLease, now = new Date()): boolean {
  return now.getTime() >= new Date(lease.expiresAt).getTime();
}

/** 续租（心跳） */
export function heartbeat(
  stage: StageFile,
  now = new Date(),
  leaseMs = DEFAULT_LEASE_MS,
): StageFile {
  if (!stage.lease) return stage;
  const iso = now.toISOString();
  return {
    ...stage,
    lease: { ...stage.lease, heartbeatAt: iso, expiresAt: new Date(now.getTime() + leaseMs).toISOString() },
    updatedAt: iso,
  };
}

/** 标记阶段完成并推进到下一阶段（done 为终态） */
export function completePhase(stage: StageFile, phase: StagePhase, now = new Date()): StageFile {
  const completed = stage.completed.includes(phase) ? stage.completed : [...stage.completed, phase];
  const idx = STAGE_PHASES.indexOf(phase);
  const next = idx >= 0 && idx < STAGE_PHASES.length - 1 ? STAGE_PHASES[idx + 1] : 'done';
  return { ...stage, phase: next, completed, updatedAt: now.toISOString() };
}

/** 续跑：已完成阶段全部跳过，返回下一阶段 */
export function resumePhase(stage: StageFile): StagePhase {
  return stage.phase === 'done' ? 'done' : stage.phase;
}

/**
 * 孤儿判定：stage 的 lease 过期且距最后更新超过 orphanMs → 孤儿，下次触发可回收。
 * 只判定，不删除（删除是不可逆操作，留接线层 + 用户确认）。
 */
export function isOrphan(stage: StageFile, now = new Date(), orphanMs = 24 * 60 * 60 * 1000): boolean {
  if (stage.phase === 'done') return false;
  const stale = now.getTime() - new Date(stage.updatedAt).getTime() > orphanMs;
  return stale && (stage.lease === null || isLeaseExpired(stage.lease, now));
}
