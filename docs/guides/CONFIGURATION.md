# 配置

## 读取顺序

环境变量 > 记忆目录 `.env` > 插件目录 `.env`（后者覆盖前者）。完整示例见 [.env.example](../../.env.example)。

## 数据目录

| 变量 | 作用 |
|---|---|
| `AI_MEMORY_ROOT` | 记忆目录，默认插件自带 `data/memory` |
| `AI_MEMORY_DATA_ROOT` | 数据根目录，默认插件自带 `data` |

## 模型配置

结构：先定义 provider（地址 / 密钥 / 协议），再把角色指向 provider + 模型。密钥为空表示不发 Authorization 头（本地模型常用）。

```bash
AI_MEMORY_PROVIDER_LOCAL_BASE_URL=http://127.0.0.1:11434/v1
AI_MEMORY_PROVIDER_LOCAL_API=openai
AI_MEMORY_ROLE_LLM_PROVIDER=local
AI_MEMORY_ROLE_LLM_MODEL=qwen2.5:7b
AI_MEMORY_ROLE_DECISION_PROVIDER=local
AI_MEMORY_ROLE_DECISION_MODEL=qwen2.5:7b
```

协议：`openai`（通用 chat/embeddings）、`rerank`、`systemone`（决策模型私有协议）、`dsh`（宿主注入，需宿主支持）。

角色：`embed` / `rerank` / `llm` / `decision` / `decisionfallback` / `distill` / `judge`。本地决策模型用 `api=openai` 时自动走 JSON 兜底。

## 护栏

三本账：会话账（只记账不限额）、蒸馏账（日调用/token 上限）、评测账（独立上限）。连续失败或额度错误会熔断；熔断时间可配。

## 闪回（DSH 插件模式）

不注入判定：≤14 字节只是快速预筛，仍要看功能句表与库词汇表；双层节流默认 0.68 档（8 轮窗口、上限 6、下限 3），另有 0.86 档与必闪的 1.0 档。

## 配置踩坑

- 配置键名必须与源码一致；旧版曾有静默失效的键，已在 0.1.1 修正。
- 记忆根要动态解析，写死路径会在数据迁移后失效。