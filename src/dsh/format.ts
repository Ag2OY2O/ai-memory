/**
 * DSH 会话适配层 · 记忆范本模板
 * 位置：<记忆根>/_memory-format.md
 * 内容**只放结构**（frontmatter 字段清单 + 正文区块 + 最小示例）。
 * 边界规则（什么值得记/禁止什么）**不放范本**，归「记住」工具 description —— 同一信息源铁律。
 * 下划线前缀 = scanMemoryFiles 已排除（manager.ts isMetaFile），范本不会进索引。
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const FORMAT_FILENAME = '_memory-format.md';

export const FORMAT_TEMPLATE = `# 记忆文件结构范本（给「记住」工具用）
本文件不是记忆（下划线前缀，不进索引）。边界规则在「记住」工具说明里，这里只讲结构。

## 一条记忆 = 一个 .md 文件
文件名由工具生成，不要自己命名。

## frontmatter 字段清单
- id: 工具生成，不要手写
- type: 九类之一（identity/principle/method/lesson/decision/convention/knowledge/preference/state）
- status: active（新建默认）
- trust: 由工具推导（用户说过=user_stated，别的=agent_inferred）
- claimKey: 可选，同 key 才可能冲突
- layer: global / project / user（默认 project）
- applicability: 适用条件（必填，写不出就别记）
- created / updated: 日期 YYYY-MM-DD（工具填）

## 正文区块
# 标题（≤14 字，可省，工具截结论兜底）

## 重要结论
一句话结论。一条记忆只放一个结论。

## 会话原文
<source at="YYYY-MM-DD" speaker="user" session="会话id" range="msg 12~15">
    逐字原文，由工具回查证据指针自动填入，不要手写。
</source>

## 最小示例
---
id: mem_20261126_120000_001_abc123
type: convention
status: active
trust: user_stated
layer: project
applicability: "在项目里提交代码时"
created: 2026-11-26
updated: 2026-11-26
---

# 提交用 dsh 身份

## 重要结论
提交 git 时用 dsh 作为 author 身份。

## 会话原文
<source at="2026-11-26" speaker="user" session="session-abc" range="msg 12~13">
    提交时用 dsh 身份，别用人类身份。
</source>
`;

/** 安装范本到记忆根（幂等：已存在不覆盖，防用户改过范本被冲掉） */
export async function installFormatTemplate(memoryRoot: string): Promise<{ path: string; created: boolean }> {
  const path = join(memoryRoot, FORMAT_FILENAME);
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, FORMAT_TEMPLATE, { encoding: 'utf8', flag: 'wx' });
    return { path, created: true };
  } catch (e) {
    // EEXIST = 已存在，幂等返回；其他错误抛给调用方
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return { path, created: false };
    throw e;
  }
}
