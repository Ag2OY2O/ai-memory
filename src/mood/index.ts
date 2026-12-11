/**
 * ai-memory/mood —— 心情系统（工作驱动版）
 * 独立意义：与记忆系统完全无关。你可以只装心情不装记忆，反之亦然。
 * inject: [] （无依赖，独立激活）
 */

/** 心情只保留工作/认知类，剔除所有关系型情绪 */
// 激活层：旧 8 类函数与新 6 状态函数同名，显式别名避免 export * 静默覆盖
export {
  moodIntensity, classifyMood as classifyMoodV2, decayMood, stylePrefix,
  passesTripleGate, moodPrefix,
} from './activate.js';
export type { MoodSignals, MoodState, MoodCause, MoodVerdict } from './activate.js';

export type MoodKind =
  | 'focused'    // 专注
  | 'curious'    // 好奇
  | 'smooth'     // 顺畅
  | 'tired'      // 疲惫
  | 'stuck'      // 卡住
  | 'frustrated' // 挫败
  | 'clear'      // 豁然开朗
  | 'neutral';   // 中性（基线）

/** 唯一允许的输入：工作信号 */
export interface WorkSignal {
  /** 工具调用失败次数 */
  toolErrors: number;
  /** 同一问题重复尝试轮次 */
  retryRounds: number;
  /** 上下文占用率 0-1 */
  contextPressure: number;
  /**
   * 新增文件/新建记忆数（可被动观测的行为量）
   * 替代原 learnedSomething（自评，违反判据可用性铁律）
   */
  newArtifacts?: number;
}

/** 一次通过 = 零错误且未重试（由行为推导，不由模型自评） */
function isFirstTry(sig: WorkSignal): boolean {
  return sig.toolErrors === 0 && sig.retryRounds <= 1;
}

const BASELINE = 0.5;

/** 从工作信号推算心情强度（0-1），纯规则零成本 */
export function computeMoodLevel(sig: WorkSignal): number {
  let v = BASELINE;
  v -= Math.min(0.3, sig.toolErrors * 0.05);
  v -= Math.min(0.2, (sig.retryRounds - 1) * 0.04);
  v += isFirstTry(sig) ? 0.15 : 0;
  v -= Math.min(0.2, sig.contextPressure * 0.2);
  v += Math.min(0.1, (sig.newArtifacts ?? 0) * 0.05);
  return Math.max(0, Math.min(1, v));
}

/** 心情 → 风格参数（只影响表面，不影响任何决策） */
export interface StyleParams {
  /** emoji 密度 0-3 */
  emojiDensity: number;
  /** 句子长度倾向：short/medium/long */
  sentenceLength: 'short' | 'medium' | 'long';
  /** 是否使用语气词 */
  useParticles: boolean;
}

export function moodToStyle(kind: MoodKind): StyleParams {
  switch (kind) {
    case 'smooth':   return { emojiDensity: 2, sentenceLength: 'medium', useParticles: true };
    case 'clear':    return { emojiDensity: 2, sentenceLength: 'medium', useParticles: true };
    case 'curious':  return { emojiDensity: 2, sentenceLength: 'long',   useParticles: true };
    case 'focused':  return { emojiDensity: 1, sentenceLength: 'medium', useParticles: false };
    case 'tired':    return { emojiDensity: 0, sentenceLength: 'short',  useParticles: false };
    case 'stuck':    return { emojiDensity: 0, sentenceLength: 'short',  useParticles: false };
    case 'frustrated': return { emojiDensity: 0, sentenceLength: 'short', useParticles: false };
    default:         return { emojiDensity: 1, sentenceLength: 'medium', useParticles: false };
  }
}

/** 从信号判定心情种类 */
export function classifyMood(sig: WorkSignal): MoodKind {
  const lvl = computeMoodLevel(sig);
  if ((sig.newArtifacts ?? 0) >= 2 && lvl > 0.6) return 'clear';
  if (isFirstTry(sig) && lvl > 0.6) return 'smooth';
  if (sig.toolErrors === 0 && sig.retryRounds <= 1) return 'focused';
  if (sig.toolErrors >= 3) return 'frustrated';
  if (sig.retryRounds >= 3) return 'stuck';
  if (sig.contextPressure > 0.8) return 'tired';
  return 'neutral';
}
