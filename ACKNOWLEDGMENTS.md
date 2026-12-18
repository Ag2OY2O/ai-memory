# 致谢与第三方归属

## 项目灵感

- DSH（DeepSeek Harness）：插件运行宿主之一，其可选插件机制使本项目能作为会话记忆层接入。
- 各类长期记忆与基准项目：为本项目的检索、蒸馏与评测设计提供参考。

## 开源依赖

- [@lancedb/lancedb](https://www.npmjs.com/package/@lancedb/lancedb)（Apache-2.0）：可选向量检索后端，未安装时自动降级为纯关键词检索。
- TypeScript / Node.js / Vitest：构建与测试工具链。

完整依赖与许可证见 `pnpm-lock.yaml`。第三方商标与版权归各自所有者所有。

## 许可证

本项目采用 Apache-2.0，见 [LICENSE](LICENSE)。