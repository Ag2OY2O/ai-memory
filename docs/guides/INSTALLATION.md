# 安装

## 环境要求

- Node.js 22.19+ 或 24+
- npm 或 pnpm
- 可选：本地或云端 embedding 服务（启用语义检索时需要）

## 从 npm 安装

```bash
npm i @ag2o/ai-memory
```

安装后可用 `ai-memory` 或短命令 `aimem`。

## 从源码构建

```bash
git clone https://github.com/Ag2OY2O/ai-memory.git
cd ai-memory
pnpm install
pnpm build
pnpm test
```

产物在 `lib/`。`pnpm build` 实际执行 `tsc -p tsconfig.json`。

## 可选依赖

@lancedb/lancedb 是 optional dependency：装了才有向量召回，没装会自动退回纯 BM25 关键词检索。缺失其他模型配置时同样降级，不会启动失败。

## 作为 DSH 插件

插件代码已就绪，但界面挂载取决于 DSH 宿主版本；详见 [COMPATIBILITY.md](COMPATIBILITY.md)。不挂载时 CLI 完全可用。

## 验证安装

```bash
ai-memory status
```

能看到记忆库状态即安装成功。