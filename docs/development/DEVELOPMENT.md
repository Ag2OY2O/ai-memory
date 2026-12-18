# 开发

## 环境

- Node.js 22.19+ 或 24+
- pnpm（源码构建与测试）
- 可选：本地模型服务（跑涉及模型的测试时）

## 起步

```bash
pnpm install
pnpm build
pnpm test
```

## 代码组织

核心逻辑在 `src/core/`，宿主适配在 `src/dsh/`，面板数据在 `src/panel/`，CLI 在 `src/cli/`。详见 [ARCHITECTURE.md](../architecture/ARCHITECTURE.md)。

## 约定

- TypeScript strict；公共 API 带类型定义。
- 配置键名必须与源码一致；改配置格式要同步 `.env.example` 与文档。
- 提示词与解析器同源；改协议要同步两侧。
- 记忆文件是唯一真源；不要写逻辑去直接改已有正文。
- 改动后 `npx tsc --noEmit` 和 `npx vitest run` 都要通过。

## 提交

提交信息写清「改了什么、为什么」。一个提交做一件事。不要提交密钥、个人路径、运行数据。

详见 [CONTRIBUTING.md](../../CONTRIBUTING.md) 与 [TESTING.md](TESTING.md)。