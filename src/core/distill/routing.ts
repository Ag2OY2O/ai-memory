/**
 * writer 批次 · 三级分流决策（ 第6/7阶段，）
 * ① layer=global → 必须过审判（verdict=pass 才写 global，reject 降级 project）
 * ② 容量满 → 进 pending 降级队列（不硬写，等整理）
 * ③ 同 claimKey 异结论 → 冲突走融合/审判，不直接写
 * 本模块是纯函数：只给决策，不执行 IO / 不改文件。调用方按 verdict 执行。
 */
import type { Layer } from '../types/categories.js';

export interface RoutingInput {
  /** 目标层级 */
  layer: Layer;
  /** 审判结果（global 必经；project 可为 undefined） */
  verdict?: 'pass' | 'reject';
  /** 目标类目容量是否已满 */
  capacityFull: boolean;
  /** 同 claimKey 是否已有异结论（冲突） */
  claimConflict: boolean;
  /** 是否判为「同一件事又一证据」（走融合追加，不新建） */
  sameMatter: boolean;
}

export type RoutingDecision =
  | 'write-global'    // 过审，写全局
  | 'write-project'   // 项目层直写 / 全局驳回降级
  | 'write-user'      // user 层直写
  | 'fuse'            // 同一件事又一证据 → 融合追加
  | 'pending'         // 容量满 → 降级队列
  | 'trial'           // 还需审判
  | 'conflict'        // 同 claimKey 异结论 → 走冲突流程，不直写
  | 'skip';           // 无需写入

export interface RoutingResult {
  decision: RoutingDecision;
  reason: string;
}

/**
 * 三级分流纯决策。优先级（先判更强的约束）：
 * 容量满 → pending（任何层都不硬写）
 * 冲突 → conflict（不直写，走三级漏斗）
 * 同一件事 → fuse（融合追加）
 * global 未审 → trial；已审 reject → 降级 project；pass → write-global
 * user → write-user
 * project → write-project
 */
export function route(input: RoutingInput): RoutingResult {
  if (input.capacityFull) {
    return { decision: 'pending', reason: '容量满，进降级队列等整理' };
  }
  if (input.claimConflict) {
    return { decision: 'conflict', reason: '同 claimKey 异结论，走冲突/审判，不直写' };
  }
  if (input.sameMatter) {
    return { decision: 'fuse', reason: '同一件事又一证据，融合追加' };
  }
  if (input.layer === 'global') {
    if (input.verdict === undefined) return { decision: 'trial', reason: '全局记忆必须过审判' };
    if (input.verdict === 'reject') {
      return { decision: 'write-project', reason: '全局审判驳回，降级为项目记忆' };
    }
    return { decision: 'write-global', reason: '全局审判通过' };
  }
  if (input.layer === 'user') {
    return { decision: 'write-user', reason: 'user 层直写（归属轴非可见性轴）' };
  }
  return { decision: 'write-project', reason: '项目层直写' };
}

/** 是否属于「写库」动作（fusion/pending/trial/conflict/skip 都不是新建） */
export function isWriteDecision(d: RoutingDecision): boolean {
  return d === 'write-global' || d === 'write-project' || d === 'write-user';
}
