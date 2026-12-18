# 贡献指南

欢迎代码、文档、测试、翻译、问题反馈等各类贡献。

## 开始前

- 先读 [README.md](README.md) 了解项目定位，再按兴趣读 [架构](docs/architecture/ARCHITECTURE.md) 或[设计原则](docs/architecture/DESIGN_PRINCIPLES.md)。
- 不确定某个改动是否受欢迎时，先开 Issue 讨论，避免白做。

## 开发环境

```bash
git clone https://github.com/Ag2OY2O/ai-memory.git
cd ai-memory
pnpm install
pnpm build          # tsc -p tsconfig.json，产物在 lib/
pnpm test           # vitest run
```

要求 Node.js 22.19+ 或 24+。详见 [DEVELOPMENT.md](docs/development/DEVELOPMENT.md)。

## 贡献类型与方式

| 类型 | 怎么做 |
|---|---|
| Bug 报告 | 开 Issue，写清现象、环境、复现步骤、期望与实际行为。日志脱敏（去掉密钥和私人路径） |
| 功能建议 | 开 Issue 说明使用场景和理由；大改动先讨论再动手 |
| 代码 | Fork → 分支 → 改动 → 测试 → PR |
| 文档 / 翻译 | 直接 PR；保持术语一致，命令示例需实测 |
| 测试 | 补回归用例很有价值，尤其是修复 bug 时 |

## 代码与提交

- TypeScript strict；改动后 `npx tsc --noEmit` 与 `npx vitest run` 必须通过。
- 提交信息写清「改了什么、为什么」，不用「更新」这类空话。
- 不要提交 `.env`、密钥、个人路径或运行数据；`.gitignore` 已覆盖常见敏感文件。
- 一个 PR 只做一件事，便于审查。

## Pull Request

1. 目标分支为 `main`。
2. 描述改动目的、验证方式（跑了哪些命令）、相关 Issue。
3. 新增行为必须有测试；修 bug 尽量补一个能复现原问题的回归用例。
4. 文档随功能同步更新。

本项目规模不大，PR 由维护者按需审查；没有虚构的晋升制度或投票机制。

## 行为准则

参与即表示遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。