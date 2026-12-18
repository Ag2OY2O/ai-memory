# 依赖说明

| 依赖 | 类型 | 用途 |
|---|---|---|
| TypeScript | 开发 | strict 编译，产物在 `lib/` |
| Vitest | 开发 | 自动化测试 |
| @types/node | 开发 | Node 类型 |
| @lancedb/lancedb | **可选** | 向量检索后端；缺失时自动降级为纯 BM25 |

## 无原生编译依赖

默认路径不编译 C++ 扩展。LanceDB 是 optional dependency，不装也能安装和使用。

## 外部服务

模型能力（embedding / 重排 / 对话 / 决策 / 蒸馏）通过 OpenAI 兼容接口调用，可指向云端服务或本机模型。地址与密钥由用户配置，项目不内置任何凭据。

完整依赖树与许可证见 `pnpm-lock.yaml`。