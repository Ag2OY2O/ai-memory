/**
 * Harness 预设
 * 两个预设共用同一套工具实现与循环，区别在：
 * 工具白名单 + AGENTS.md 规则 + 默认层级
 * 审计预设**没有 write_memory**——它调不到不存在的工具，
 * 这比「代码里判断身份」可靠。
 */
import { ToolRegistry, subset } from './registry.js';
import {
  createMemoryTools, DISTILL_TOOL_WHITELIST, AUDIT_TOOL_WHITELIST,
  type MemoryToolContext,
} from './memory-tools.js';

export interface PresetConfig {
  name: string;
  /** 系统提示词（行为规则，类似 AGENTS.md） */
  systemPrompt: string;
  /** 可用工具白名单 */
  tools: string[];
  /** 默认写入层级 */
  defaultLayer: 'global' | 'project';
}

/** 蒸馏预设的规则 */
export const DISTILL_SYSTEM_PROMPT = `你是记忆蒸馏器运行在一个带工具的循环里。你的任务是从对话中提取值得长期记住的东西，写成记忆文件。

## 你可以用的工具
- search_memory：查已有记忆。**写之前必须先查**，确认不是重复
- read_memory：读某条记忆全文
- list_memory：看某个分类里已有什么。**写之前必须看**，确认分类正确
- write_memory：写入新记忆

## 归到哪一类（按顺序问，第一个「是」的就是）
1. 这是固定不变的定义吗 → identity
2. 这是不许/必须的约束吗 → principle
3. 这是犯过错、别再犯吗 → lesson
4. 这是选择了 A 放弃 B 吗 → decision
5. 这是约定好的做法吗 → convention
6. 这是外部世界的客观事实吗 → knowledge
7. 这是某个人的倾向吗 → preference
8. 以上都不是 → state

## 归到哪一层
换个项目还成立 → global（但全局记忆门槛更高，见下）
只在这个项目成立 → project

## 硬规则
1. 写之前必须调 search_memory 查重
2. 写之前必须调 list_memory 确认分类
3. sources 的 content 必须逐字复制原文，不许改写或概括
4. applicability 必填——写不出明确适用条件，说明这条不该记
5. 没有值得记的就直接回答「无需记录」，不要为了产出而凑数
6. 拿不准就不记——宁可漏，不可错

## 关于重复
- 同一件事的重复 → 不写，回答「与 xxx 重复」
- 同一规则在不同情境下的版本 → **要写**，且 applicability 里写明情境差异

做完后输出一句话总结写了什么（或为什么没写）。`;

/** 审计预设的规则 */
export const AUDIT_SYSTEM_PROMPT = `你在审核候选记忆，判断它够不够格写入「全局记忆」。全局记忆会影响所有项目，标准比项目记忆高。

## 你可以用的工具
- search_memory：查已有全局记忆，看有没有矛盾
- read_memory：读某条记忆全文
- list_memory：看某个分类现有内容

## 你不能做什么
你没有写入工具，改不了任何文件。你的职责只是判断。

## 判断四问（全部答「是」才放行）
1. **依据**：至少有 2 条独立原文支撑吗？（同一次对话里说两遍不算独立）
2. **普适**：换个项目这条还成立吗？请举反例或说明为什么找不到反例
3. **冲突**：和已有全局记忆矛盾吗？（先调 search_memory 查）
4. **稳定**：半年后还成立吗？（「现在用 pnpm」会变；「不许硬编码密钥」不会变）

## 输出格式
\`\`\`json
{"verdict": "pass 或 reject", "failedQuestion": 0-4, "reason": "一句话说明"}
\`\`\`

四个都「是」输出 pass，否则 reject 并说明哪个问题没过、为什么。`;

/** 创建蒸馏预设 */
export function createDistillPreset(ctx: MemoryToolContext): { registry: ToolRegistry; preset: PresetConfig } {
  const all = createMemoryTools(ctx);
  const full = new ToolRegistry().registerAll(all);
  const registry = subset(full, DISTILL_TOOL_WHITELIST);
  return {
    registry,
    preset: {
      name: 'distill',
      systemPrompt: DISTILL_SYSTEM_PROMPT,
      tools: DISTILL_TOOL_WHITELIST,
      defaultLayer: 'project',
    },
  };
}

/** 创建审计预设（无写权限） */
export function createAuditPreset(ctx: MemoryToolContext): { registry: ToolRegistry; preset: PresetConfig } {
  const all = createMemoryTools(ctx);
  const full = new ToolRegistry().registerAll(all);
  const registry = subset(full, AUDIT_TOOL_WHITELIST);
  return {
    registry,
    preset: {
      name: 'audit',
      systemPrompt: AUDIT_SYSTEM_PROMPT,
      tools: AUDIT_TOOL_WHITELIST,
      defaultLayer: 'global',
    },
  };
}
