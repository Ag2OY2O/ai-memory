# ai-memory

给 AI 助手用的**长期记忆**。记忆存成普通的 Markdown 文件，需要时按「相关 + 重要 + 新鲜」找回来，用不到的下沉但不删除。

不依赖数据库，不编译原生模块，装好就能用；也可以作为 DSH（DeepSeek Harness）的可选插件运行。

---

## 能做什么

| 能力 | 说明 |
|---|---|
| **记住** | 从对话里提炼值得长期保留的内容，写成带原文出处的 .md 文件 |
| **找回** | 关键词 + 语义混合检索，融合排序后返回最相关的几条 |
| **遗忘** | 按时间自然衰减，用得少的沉底，但永不删除 |
| **整理** | 相似条目合并（保留双方原文）、沉底的归档 |
| **可信** | 每条记忆都带原文依据；没有依据的内容不会被写入 |

记忆分九类（身份 / 原则 / 教训 / 决策 / 约定 / 知识 / 偏好 / 状态等），分三层（全局 / 项目 / 用户），互斥且完备。

## 安装

```bash
npm i @ag2o/ai-memory
```

或者从源码构建：

```bash
git clone https://github.com/Ag2OY2O/ai-memory
cd ai-memory
pnpm install && pnpm build
```

要求 Node.js 22.19+ 或 24+。唯一的可选依赖是 LanceDB（用于语义检索）；没装也能用，会自动退回纯关键词检索。

## 快速开始

```bash
# 选一个记忆目录（默认是插件自带的 data/memory）
export AI_MEMORY_ROOT=/path/to/your/memory   # Windows: set AI_MEMORY_ROOT=D:\memory

ai-memory status                 # 看看库里有什么
ai-memory search "部署方式"      # 搜一条
ai-memory list                   # 列出全部记忆
ai-memory show <id>              # 看单条
ai-memory index                  # 建索引（可选，语义检索用）
ai-memory organize               # 整理（合并 + 归档）
ai-memory verify --fix           # 体检并修复索引
ai-memory data-path              # 看数据目录在哪（含三个位置）
ai-memory data-move --to <dir>   # 一键迁移数据目录（自动加锁，安全）
```

短命令 `aimem` 等价。

## 记忆长什么样

一条记忆 = 一个 Markdown 文件：

```markdown
---
id: mem_20261205_101500_001
type: decision
layer: project
status: active
trust: user_stated
importance: 0.8
created: 2026-12-05
updated: 2026-12-05
---

# 用 TypeScript 实现

## 重要结论

选择 TypeScript，复用 DSH 的类型定义。

## 会话原文

<source at="2026-12-05" speaker="user">
    就用 TypeScript 吧。
</source>
```

`<source>` 里的原文逐字复制，不改写——这是整套系统的立身之本，也是每条记忆可追溯的原因。

## 配置

配置从 `插件目录/.env`、`记忆目录/.env`、环境变量读取，后者覆盖前者。常用项：

| 变量 | 作用 |
|---|---|
| `AI_MEMORY_ROOT` | 记忆目录（默认插件自带 `data/memory`） |
| `AI_MEMORY_DATA_ROOT` | 数据根目录（默认插件自带 `data`） |
| `AI_MEMORY_PROVIDER_<名称>_BASE_URL` | 模型服务地址 |
| `AI_MEMORY_PROVIDER_<名称>_API_KEY` | 密钥（本地模型可留空） |
| `AI_MEMORY_ROLE_<角色>_PROVIDER` | 某角色用哪个服务（角色：embed / rerank / llm / decision / distill / judge） |
| `AI_MEMORY_ROLE_<角色>_MODEL` | 某角色用哪个模型 |

### 用本地模型

把服务地址指向本机即可，密钥留空：

```bash
AI_MEMORY_PROVIDER_LOCAL_BASE_URL=http://127.0.0.1:11434/v1
AI_MEMORY_PROVIDER_LOCAL_API=openai
AI_MEMORY_ROLE_LLM_PROVIDER=local
AI_MEMORY_ROLE_LLM_MODEL=qwen2.5:7b
AI_MEMORY_ROLE_DECISION_PROVIDER=local
AI_MEMORY_ROLE_DECISION_MODEL=qwen2.5:7b
```

支持的本地服务：Ollama、llama.cpp、vLLM、Infinity、Xinference 等 OpenAI 兼容接口。

## 数据与便携

- 默认数据放在插件自带的 `data/` 下，整个目录可以直接拷走。
- 会记住三个位置：**初次安装位置**（默认）、**停留最久的位置**、**当前位置**。
- 改数据目录时自动迁移：先暂停插件、等运行中的实例让路、加锁，迁完立即解锁；失败会停手保留原数据并记录原因。
- 设置页可以改数据目录、配模型、看重要日志（重要日志按级别标红/标黄）。

## 作为 DSH 插件

本插件可以作为 DSH 的可选配套插件运行，也可以完全独立使用（CLI 即可）。

## 许可证

Apache-2.0
