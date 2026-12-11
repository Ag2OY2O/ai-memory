/**
 * ai-memory/core —— 记忆核心
 * 独立意义：装上即可读写记忆、检索片段。没有它，其他组件都无意义。
 * inject: [] （无依赖，独立激活）
 */
export { chunkMarkdown, iterLines, computeChunkId } from './chunk/chunker.js';
export type { ChunkOptions } from './chunk/chunker.js';
export { parseMemoryFile, serializeMemory, readMemoryFile, writeMemoryFile } from './store/markdown.js';
export { FtsIndex, sanitizeFtsQuery } from './index/fts.js';
export { fillVectorIndex, vectorCachePath } from './index/vector-index.js';
export type { EmbedLike, VectorCache, FillReport } from './index/vector-index.js';
export { LanceVectorStore } from './index/lancedb.js';
export { DEFAULT_VECTOR_DB_PATH, resolveVectorDbPath } from './index/vector-path.js';
export { rrfFuse, ruleRerank, DEFAULT_RANK_WEIGHTS } from './search/rrf.js';
export type { ChannelResult, RankSignals, RankWeights } from './search/rrf.js';
export { hybridSearch } from './search/index.js';
export type { HybridSearchDeps, VectorSearcher, Embedder } from './search/index.js';
export * from './types/index.js';
export { applyRerank, decideLevelByModel, requestEscalation, resolveLevel, needsApproval, DEFAULT_RERANK_CONFIG } from './search/rerank.js';
export type { RerankLevel, RerankConfig, QuerySignals, RerankExecutor } from './search/rerank.js';
export { recordFallback, recentFallbacks, hasDegradation, clearFallbacks, setFallbackSink } from './log.js';
export type { FallbackEvent } from './log.js';
export { powerLawStrength, layeredStrength, onRecall, shouldArchive, evaluateAll, previewCurve, DEFAULT_DECAY_PARAMS, RECALL_DECAY_FACTORS, LAYER_COEFFS } from './decay/powerlaw.js';
export type { DecayParams, DecayCandidate, DecayResult, RecallKind, LayerCoeff } from './decay/powerlaw.js';
export { markWriter, isDshWritten, clearDshMark, WRITER_TAGS } from './store/writer-tags.js';
export type { WriterKind } from './store/writer-tags.js';
export { acquireLock, withLock, readLock, isWriteInProgress, defaultLockPath } from './store/lock.js';
export type { LockInfo, LockOptions } from './store/lock.js';

// A5 使用回路（， 纯计算模块）
export {
  EXPLORATION_DEFAULTS, birthBonus, sleepBonus, explorationScore, explorationCeiling,
  withDefaults as explorationDefaults,
} from './a5/exploration.js';
export type { ExplorationParams } from './a5/exploration.js';
export {
  IMPORTANCE_LOG_DEFAULTS, netEvidence, importanceDelta, applyDelta, eventsForDelta,
  withDefaults as importanceLogDefaults,
} from './a5/importance-log.js';
export type { ImportanceLogParams, EvidenceTally } from './a5/importance-log.js';
export {
  LADDER_DEFAULTS, ladderVerdict, bumpCount, ladderSteps,
  withDefaults as ladderDefaults,
} from './a5/archive-ladder.js';
export type { LadderParams, LadderState, LadderVerdict } from './a5/archive-ladder.js';
export { checkConsistency, consistencySummary, isArchivedPath } from './a5/consistency.js';
export type { LocationProbe, ConsistencyIssue } from './a5/consistency.js';

// writer 批次
export { FUSION_MUTABLE_FIELDS, FUSION_FROZEN_FIELDS, fusionViolations, fuseAppend } from './distill/fusion-guard.js';
export {
  STAGE_PHASES, DEFAULT_LEASE_MS, newStage, acquireLease, isLeaseExpired,
  heartbeat, completePhase, resumePhase, isOrphan,
} from './distill/stage.js';
export type { StagePhase, StageLease, StageFile } from './distill/stage.js';
export { route, isWriteDecision } from './distill/routing.js';
export type { RoutingInput, RoutingDecision, RoutingResult } from './distill/routing.js';
export { planRelocate, recastId, recastOnExist } from './distill/relocate.js';
export type { RelocateOrigin, RelocatePlan } from './distill/relocate.js';
export { moveWithWx, stagePath, saveStage, loadStage, reclaimOrphans } from './distill/relocate-io.js';
export type { MoveOutcome, ReclaimReport } from './distill/relocate-io.js';

// 自进化
export * from './evolution/index.js';
