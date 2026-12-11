/**
 * 蒸馏提示词
 * 设计原则（来自 45 期论文的共识）：
 * - 规则要少：规则越多遵守率越低，四条被遵守的胜过十一条被忽略的
 * - 不照搬任何一家的模板：字段、分类、形态都是我们自己的
 * - 明确写出「什么不值得记」，比只写「什么值得记」有效
 */
import { GLOBAL_CATEGORIES, PROJECT_CATEGORIES } from '../types/categories.js';

/** 九类判定链（从代码常量插值，保证提示词与校验器一致） */
function categoryChain(): string {
  const order: Array<[string, string]> = [
    ['identity', '这是固定不变的定义吗'],
    ['principle', '这是不许/必须的约束吗'],
    ['lesson', '这是犯过错、别再犯吗'],
    ['decision', '这是选择了 A 放弃 B 吗'],
    ['convention', '这是约定好的做法吗'],
    ['knowledge', '这是外部世界的客观事实吗'],
    ['preference', '这是某个人的倾向吗'],
    ['state', '以上都不是'],
  ];
  return order.map(([k, q], i) => `${i + 1}. ${q}？ → ${k}`).join('\n');
}

export function buildDistillSystemPrompt(): string {
  return `你是记忆蒸馏器。从对话中提取值得长期记住的内容，输出 JSON。

## 默认语境
记忆正文一律用中文书写。sources 只回原文段落编号，拼接由代码完成，不许复述或翻译原文。

## 原文引用方式
原文以 [1][2]… 编号给出。sources 填**编号数组**（如 [3,7,8]，顺序不用管，工具自动升序拼接；跳号处自动插省略号）。**不要把原文文字抄进 sources。**
## 什么值得记
只记这三类，其余忽略：
- 用户明确表达的东西（偏好、要求、事实）
- 做过的决定及其理由
- 踩过的坑及怎么解决的

不记：闲聊天、过程中间态、已写在代码或配置文件里的东西、能随时从文件读出来的东西。

## 归到哪一类
按顺序问，第一个「是」的就是：
${categoryChain()}

## 归到哪一层
换个项目还成立 → global
只在这个项目成立 → project

## 关于重复
写新条目前，先看下面给你的「相关旧记忆」。
- 如果是同一件事的重复 → 不要写，改为在回复里注明「与 xxx 重复」
- 如果是同一规则在不同情境下的版本 → **要写**，且必须在 applicability 里写明适用条件
  例：「本机用 pnpm」和「云服务器用 npm」不是重复，是两个情境，都保留

## 输出格式
{"items":[{
  "type": "九类之一",
  "layer": "global 或 project",
  "title": "一句话标题，不超过40字",
  "conclusion": "结论正文，一到三句",
  "applicability": "适用条件，什么情况下这条成立（必填）",
  "sources": [3, 7, 8],
  "claimKey": "可选，同key才可能冲突",
  "confidence": 0.0-1.0
}]}

## 硬规则
1. 只输出 JSON，不要解释文字。
2. sources 只填编号数组，不许复述原文文字（拼接由代码完成）。
3. applicability 必填，写不出明确条件说明这条不该记。
4. 没有值得记的内容就输出 {"items":[]}，不要凑数。
5. 拿不准就不记——宁可漏，不可错。`;
}

/** 组装用户消息：待蒸馏内容 + 预先检索的相关旧记忆 */
export function buildDistillUserPrompt(input: {
  conversation: string;
  relatedMemories: Array<{ id: string; title: string; conclusion: string; type: string; applicability?: string }>;
  projectName: string;
  today: string;
}): string {
  const related = input.relatedMemories.length
    ? input.relatedMemories.map((m, i) =>
        `[${i + 1}] id=${m.id} type=${m.type} title=${m.title}\n    结论：${m.conclusion}${m.applicability ? `\n    适用条件：${m.applicability}` : ''}`,
      ).join('\n')
    : '（无相关旧记忆）';

  return `当前项目：${input.projectName}
今天：${input.today}

## 相关旧记忆（插件已检索，供你判断重复与情境差异）
${related}

## 待蒸馏的对话
${input.conversation}`;
}

/**
 * 质量自评提示词（当前未接入：assembleQuality 五项全代码计算，模型自评不可信）。
 * 保留仅为协议参考；若将来启用，需同步 parseItems 读取 applicabilityScore/clarityScore。
 */
export function buildQualitySelfCheckPrompt(): string {
  return `对上面你产出的每一条记忆，自评这两项的得分（满分分别是 25 和 20）：

applicabilityScore（0-25）：
  - 25：写明了可判定的适用条件（如「仅当表里有时间字段」）
  - 12：写了但比较模糊（如「在大多数情况下」）
  - 0：没写或写的是「通用」「一般」

clarityScore（0-20）：
  - 20：结论明确、具体、可执行
  - 8：比较笼统但还能用
  - 0：空话（「要认真」「要注意」「需谨慎」这类）

在每条 item 里加上这两个字段：applicabilityScore、clarityScore。`;
}

/** 把分类词表导出来，供别处校验用 */
export const CATEGORY_KEYS = [...GLOBAL_CATEGORIES, ...PROJECT_CATEGORIES].map(c => c.key);


/**
 * 第一段提示词：让模型判断「产出记忆前需要了解哪些历史」
 * 关键：它不知道库里有啥，只能凭语义推断「这类话题可能涉及哪些旧记忆」。
 */
export function buildRetrievalIntentPrompt(maxQueries: number): string {
  return `分析下面这段对话。在产出记忆之前，你可能需要先了解一些历史记忆来避免重复或误判。

请判断：**如果要产出准确的记忆，需要先检索回哪些历史记忆？**

输出 2 到 ${maxQueries} 个检索查询，每个是一个简短的主题词或短语，JSON 格式：
{"queries": ["查询1", "查询2"]}

判断依据：
- 对话里提到的技术选型、已做过的决定 → 可能已有相关记忆
- 对话里踩的坑 → 可能之前踩过
- 对话里用户表达的偏好 → 可能之前说过
- 如果是全新话题 → 可以只输出 1 个或空数组

只输出 JSON，不要解释。`;
}

/**
 * 第二段提示词的追加部分
 * 注意：前两条 messages（system + 会话全文）必须与第一段逐字相同，否则 KV 缓存失效。
 * 这里生成的只是追加在后面的内容。
 */
export function buildSecondPassPrompt(input: {
  queries: string[];
  relatedMemories: Array<{ id: string; title: string; content: string; type: string; applicability?: string }>;
  maxCharsPerItem: number;
  /** 今天的日期（YYYY-MM-DD）。必填，用于 sources 的 at 字段，防止模型瞎编日期 */
  today: string;
}): string {
  const q = input.queries.length ? input.queries.join('、') : '（你之前判断无需检索历史）';
  const dateRule = `今天是 ${input.today}。sources 里每条的 at 字段**必须**用这个日期，不要自己编。`;
  const memo = input.relatedMemories.length
    ? input.relatedMemories.map((m, i) =>
        `[${i + 1}] id=${m.id} type=${m.type}
    标题：${m.title}
    ${m.applicability ? `适用条件：${m.applicability}\n    ` : ''}内容：${input.maxCharsPerItem > 0 ? m.content.slice(0, input.maxCharsPerItem) : m.content}`,
      ).join('\n\n')
    : '（未检索到相关旧记忆）';

  return `你之前判断需要检索：${q}

以下是检索结果：

${memo}

现在请根据以上信息产出记忆。注意判断每条是「重复」还是「不同情境的版本」。`;
}
