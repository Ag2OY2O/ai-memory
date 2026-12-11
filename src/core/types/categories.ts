/**
 * 记忆分类定义（九类，稿八类 + 增 method）
 * 2. 不许/必须的约束？ → principle
 * 3. 犯过错、别再犯？ → lesson
 * 4. 选了 A 放弃 B？ → decision
 * 5. 约定好的做法？ → convention
 */

export interface CategoryDef {
  /** 英文目录名 / 内部标识 */
  key: string;
  /** 中文显示名 */
  cn: string;
  /** 判定问题（第一个答「是」的归此类） */
  question: string;
  /** 这一类管什么 */
  desc: string;
  /** 该类默认 λ（衰减速率） */
  lambda: number;
  /** 该类默认 α（衰减指数） */
  alpha: number;
  /** 该类永久度秩（-1~+1，出生分 initialImportance 的类型系数；稿，与 λ/α 同向单调） */
  typeCoeff: number;
  /** 写入门槛：质量分下限（0 = 用全局默认） */
  minQuality?: number;
}

/** 记忆层级（三值， user 层立项） */
export type Layer = 'global' | 'project' | 'user';

/** 九类判定链（顺序固定，提示词与校验器共用这一份） */
export const CATEGORY_CHAIN: CategoryDef[] = [
  {
    key: 'identity', cn: '身份',
    question: '这是固定不变的定义吗',
    desc: '我是谁、用户是谁、这个项目是什么——长期不变的事实',
    lambda: 0.002, alpha: 0.5, typeCoeff: 1, minQuality: 86,
  },
  {
    key: 'principle', cn: '原则',
    question: '这是不许/必须的约束吗',
    desc: '红线、硬约束、必须遵守的规矩',
    lambda: 0.0022, alpha: 0.5025, typeCoeff: 0.8, minQuality: 86,
  },
  {
    key: 'method', cn: '方法',
    question: '这是该怎么做的做事方法吗',
    desc: '可执行的做事姿势、操作规程——比原则主动（刹车 vs 方向盘），比教训不依赖犯错',
    lambda: 0.0026, alpha: 0.50375, typeCoeff: 0.7, minQuality: 86,
  },
  {
    key: 'lesson', cn: '教训',
    question: '这是犯过错、别再犯吗',
    desc: '踩过的坑、错误做法、为什么错、怎么避免',
    lambda: 0.003, alpha: 0.505, typeCoeff: 0.6, minQuality: 68,
  },
  {
    key: 'decision', cn: '决策',
    question: '这是选择了 A 放弃 B 吗',
    desc: '技术选型、架构决定、以及为什么这么选——大量决策是临时的；持久决策经「类型演化通道」升格 convention（自进化家族，待讨论）',
    lambda: 0.006, alpha: 0.8, typeCoeff: 0.15, minQuality: 68,
  },
  {
    key: 'convention', cn: '约定',
    question: '这是约定好的做法吗',
    desc: '项目规范、命名约定、工作流程——沿用多年的规范比多数决策持久',
    lambda: 0.004, alpha: 0.6, typeCoeff: 0.45, minQuality: 68,
  },
  {
    key: 'knowledge', cn: '知识',
    question: '这是外部世界的客观事实吗',
    desc: '技术事实、领域常识、可验证的客观信息——技术事实会过时，衰减快于偏好',
    lambda: 0.008, alpha: 0.9, typeCoeff: -0.2, minQuality: 68,
  },
  {
    key: 'preference', cn: '偏好',
    question: '这是某个人的倾向吗',
    desc: '用户的喜好、风格倾向、习惯——会随时间变，但漂移缓慢（十年尺度基本不变，十年内会漂）',
    lambda: 0.005, alpha: 0.7, typeCoeff: 0.3, minQuality: 68,
  },
  {
    key: 'state', cn: '状态',
    question: '以上都不是',
    desc: '当前进展、临时状态——变化最快',
    lambda: 0.03, alpha: 1.1, typeCoeff: -0.86, minQuality: 68,
  },
];

/** 兼容旧接口：全局分类（现在与项目共用同一分类链） */
export const GLOBAL_CATEGORIES = CATEGORY_CHAIN;
export const PROJECT_CATEGORIES = CATEGORY_CHAIN;
export const ALL_CATEGORIES = CATEGORY_CHAIN;

/** 兜底：找不到就归入 state */
export function fallbackCategory(): CategoryDef {
  return CATEGORY_CHAIN[CATEGORY_CHAIN.length - 1];
}

/** 按 key 查分类定义 */
export function findCategory(key: string): CategoryDef | undefined {
  return CATEGORY_CHAIN.find(c => c.key === key);
}

/**
 * 目录布局（只用两层，不嵌套）
 * 记忆根目录/
 * ├── global/<类>/ ← 全局记忆
 * └── projects/<项目>/<类>/ ← 项目记忆
 */
export function categoryPath(
  scope: Layer,
  projectName: string | undefined,
  categoryKey: string,
): string {
  const cat = findCategory(categoryKey) ?? fallbackCategory();
  if (scope === 'global') return `global/${cat.key}`;
  if (scope === 'user') return `user/${cat.key}`;
  return `projects/${projectName ?? 'unknown'}/${cat.key}`;
}

/** 生成九类判定链文本（供提示词插值，保证与校验器一致） */
export function categoryChainText(): string {
  return CATEGORY_CHAIN
    .map((c, i) => `${i + 1}. ${c.question}？ → ${c.key}`)
    .join('\n');
}
