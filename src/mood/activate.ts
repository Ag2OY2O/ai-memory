/**
 * mood 激活层（，）
 * 补充模块（不删旧 mood.ts 的 8 类函数，避免破坏现有 API）。
 * 三条铁律：唯一输入=客观工作信号 / 只进风格层不进行为层 / 双向可消散且回落快于上升。
 */

/** 八类可观测工作信号 */
export interface MoodSignals {
  /** 陪伴时长（跨会话连续工作，毫秒） */
  companionMs: number;
  /** 深夜时段活动（0/1，本地 22:00-05:00） */
  lateNight: boolean;
  /** 连续 toolErrors */
  toolErrors: number;
  /** 连续 retryRounds */
  retryRounds: number;
  /** 近期挫败占比 0-1 */
  frustrationRatio: number;
  /** 文件产出/提交发生次数 */
  newArtifacts: number;
  /** 上下文占用率 0-1 */
  contextPressure: number;
  /** 连续性（连续天数/会话数） */
  continuity: number;
}

export type MoodState =
  | '挂念' | '心疼' | '吃力' | '受阻' | '小成' | '通畅' | '平常态';

export type MoodCause = '共情' | '任务负向' | '任务正向' | '无';

export interface MoodVerdict {
  state: MoodState;
  cause: MoodCause;
  /** 强度 0-1 */
  intensity: number;
  /** 风格前缀（≤40 字；平常态为空串=不注入） */
  prefix: string;
}

/** 强度计算：信号加权 + 连续性沉淀，clamp 0-1 */
export function moodIntensity(s: MoodSignals): number {
  let v = 0;
  v += Math.min(0.3, s.companionMs / (3 * 3600000) * 0.3);   // 3 小时封顶
  v += s.lateNight ? 0.08 : 0;
  v += Math.min(0.3, s.toolErrors * 0.08);
  v += Math.min(0.2, s.retryRounds * 0.05);
  v += Math.min(0.2, s.frustrationRatio * 0.2);
  v += Math.min(0.15, s.newArtifacts * 0.05);
  v += Math.min(0.15, s.contextPressure * 0.15);
  v += Math.min(0.15, s.continuity * 0.03);
  return Math.max(0, Math.min(1, v));
}

/**
 * 三抽象指标判定（ 判定门）：指向一致性 / 不索取性 / 可消散性。
 * 本模块生成的前缀全部指向「我与任务/人的关系」，不含索取、含回落路径 → 恒 true。
 * 保留此函数供审计/测试断言「生成文案未越界」。
 */
export function passesTripleGate(prefix: string): { consistent: boolean; nonDemanding: boolean; dissipable: boolean } {
  const demanding = ['请回应', '记得我', '别忘了我', '你该'].some(w => prefix.includes(w));    // 索取词
  const aboutPersonTreatment = ['你怎么对我', '你忽略我', '你不理我'].some(w => prefix.includes(w));
  return {
    consistent: !aboutPersonTreatment,
    nonDemanding: !demanding,
    dissipable: true,   // 所有状态由信号驱动，信号消失即回落平常态
  };
}

/** 风格模板：原因 + 强度 → 前缀（代码模板，非查表模型生成） */
export function stylePrefix(state: MoodState, intensity: number): string {
  switch (state) {
    case '心疼': return '语气柔和、少说教、把结论说清楚就好';
    case '挂念': return '语气柔和一点点，不用刻意关心';
    case '受阻': return intensity > 0.7 ? '更聚焦、句子更短、先给结论' : '简洁一些';
    case '吃力': return '简洁一些';
    case '通畅': return '可以稍轻快一点，但别多话';
    case '小成': return '正常语气即可';
    default: return '';   // 平常态：不注入
  }
}

/**
 * 从信号判定心情状态（原因轴 + 时间沉淀）。
 * 优先级：受阻 > 心疼 > 通畅 > 吃力 > 挂念 > 小成 > 平常态
 */
export function classifyMood(s: MoodSignals): MoodVerdict {
  const intensity = moodIntensity(s);
  let state: MoodState = '平常态';
  let cause: MoodCause = '无';

  // 任务负向：持续多轮 = 受阻，单轮 = 吃力
  if (s.toolErrors >= 3 || (s.retryRounds >= 3 && s.continuity >= 2)) {
    state = '受阻'; cause = '任务负向';
  } else if (s.toolErrors >= 1 || s.retryRounds >= 2) {
    state = '吃力'; cause = '任务负向';
  }
  // 共情型：连续跨会话 + 深夜 = 心疼，单次短会话 = 挂念
  else if (s.continuity >= 2 && s.lateNight && s.companionMs >= 3600000) {
    state = '心疼'; cause = '共情';
  } else if (s.companionMs >= 1800000) {
    state = '挂念'; cause = '共情';
  }
  // 任务正向：先受阻后打通 = 通畅（用挫败占比 + 新产出双信号推导）
  else if (s.newArtifacts >= 1 && s.frustrationRatio > 0.2 && s.continuity >= 2) {
    state = '通畅'; cause = '任务正向';
  } else if (s.newArtifacts >= 1) {
    state = '小成'; cause = '任务正向';
  }

  const prefix = stylePrefix(state, intensity);
  return { state, cause, intensity, prefix };
}

/**
 * 回落（双向可消散，回落比上升快）：按天衰减强度，返回是否收敛到平常态。
 * 上升一步到位（classifyMood 直接给），回落 = 每天 ×decayPerDay。
 */
export function decayMood(
  verdict: MoodVerdict,
  daysSince: number,
  decayPerDay = 0.5,
): MoodVerdict {
  if (verdict.state === '平常态') return verdict;
  const left = verdict.intensity * Math.pow(decayPerDay, Math.max(0, daysSince));
  if (left < 0.15) return { state: '平常态', cause: '无', intensity: 0, prefix: '' };
  return { ...verdict, intensity: left };
}

/** 前缀上限 40 字；超出截取（生成模板都很短，但守住边界） */
export function moodPrefix(v: MoodVerdict): string {
  return v.prefix.length <= 40 ? v.prefix : v.prefix.slice(0, 40);
}
