# 兼容性

| 环境 | 状态 |
|---|---|
| Node.js 22.19+ / 24+ | 支持 |
| npm / pnpm | 支持；源码构建用 pnpm |
| Windows / Linux / macOS | 路径处理用 Node 标准库；未针对特定平台硬编码 |
| 向量检索（LanceDB） | 可选；缺失时自动降级为纯关键词 |
| 本地模型（Ollama / vLLM / llama.cpp 等） | 支持 OpenAI 兼容接口，密钥可留空 |
| DSH 作为宿主 | 插件代码就绪；界面挂载等待宿主内核迁移 |

## 版本策略

语义化版本。`rc` 是预发布后缀；发布标签 `latest` 当前指向 `0.1.1-rc2`。预发布版本不承诺长期 API 稳定。

## 已知边界

- `applicability` 已参与检索降权（只降不排除）。
- 关键词检索无编辑距离容错。
- 机器翻译与多模态暂缓。详见 [LIMITATIONS.md](../LIMITATIONS.md)。