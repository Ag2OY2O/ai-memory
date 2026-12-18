# ai-memory

给 AI 助手用的**长期记忆**。记忆存成普通的 Markdown 文件，需要时按「相关 + 重要 + 新鲜」找回来，用不到的下沉但不删除。

不依赖数据库，不编译原生模块，装好就能用；也可以作为 DSH（DeepSeek Harness）的可选插件运行。

[![npm](https://img.shields.io/npm/v/@ag2o/ai-memory)](https://www.npmjs.com/package/@ag2o/ai-memory)
[![license](https://img.shields.io/npm/l/@ag2o/ai-memory)](LICENSE)
![tests](https://img.shields.io/badge/tests-700%20passed-brightgreen)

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

## 它解决什么问题

普通对话模型用完即忘，向量库又把记忆变成不可读的二进制。ai-memory 把记忆写回你看得见、改得动、拷得走的 Markdown 文件，同时保留可追溯的原文出处和使用统计——记忆能进化，但正文永远不被悄悄改写。

## 安装

```bash
npm i @ag2o/ai-memory
```

或从源码构建：

```bash
git clone https://github.com/Ag2OY2O/ai-memory
cd ai-memory
pnpm install && pnpm build
```

要求 Node.js 22.19+ 或 24+。唯一可选依赖是 LanceDB（语义检索）；没装也能用，自动退回纯关键词检索。

## 快速开始

```bash
export AI_MEMORY_ROOT=/path/to/your/memory   # Windows: set AI_MEMORY_ROOT=D:\memory
ai-memory status                 # 库里有什么
ai-memory search "部署方式"      # 搜一条
ai-memory list                   # 列全部
ai-memory show <id>              # 看单条全文
ai-memory index                  # 建索引（语义检索用）
ai-memory organize               # 整理（合并 + 归档）
ai-memory verify --fix           # 体检并修复索引
ai-memory data-path              # 看数据目录在哪
ai-memory data-move --to <dir>   # 一键迁移数据目录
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

## 文档导航

| 想了解 | 去看 |
|---|---|
| 背景、目标、不做的事、发展历程 | [docs/project/](docs/project/) |
| 安装、配置、使用、FAQ、排错 | [docs/guides/](docs/guides/) |
| 架构、设计原则、技术决策、技术债 | [docs/architecture/](docs/architecture/) |
| 开发、测试、构建、发布 | [docs/development/](docs/development/) |
| 已知问题与限制 | [KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md) · [LIMITATIONS.md](docs/LIMITATIONS.md) |
| 踩过的坑与经验 | [lessons-learned/](docs/lessons-learned/) |
| 路线图 | [ROADMAP.md](ROADMAP.md) |
| 贡献指南 | [CONTRIBUTING.md](CONTRIBUTING.md) |

## 配置

配置从 `插件目录/.env`、`记忆目录/.env`、环境变量读取，后者覆盖前者。完整说明见 [CONFIGURATION.md](docs/guides/CONFIGURATION.md) 和 [.env.example](.env.example)。常用项：

| 变量 | 作用 |
|---|---|
| `AI_MEMORY_ROOT` | 记忆目录（默认插件自带 `data/memory`） |
| `AI_MEMORY_PROVIDER_<名>_BASE_URL` / `_API_KEY` / `_API` | 模型服务地址 / 密钥 / 协议 |
| `AI_MEMORY_ROLE_<角色>_PROVIDER` / `_MODEL` | 某角色用哪个服务 / 模型 |

本地模型把地址指向本机、密钥留空即可（Ollama、vLLM、llama.cpp 等 OpenAI 兼容接口）。

## 已知限制

- 关键词检索没有拼写容错（词干归一只覆盖常见英文复数/词形）；中文单字错靠二元组部分兜底。
- `applicability`（适用条件）目前只写入和显示，**未参与检索过滤**——这是已知缺陷，见 [KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md)。
- 语义检索需要 embedding 模型；无模型时自动降级为纯关键词。
- 作为 DSH 插件的界面挂载依赖宿主版本，当前以 CLI 独立使用为主。

## 贡献

欢迎代码、文档、测试、翻译和问题反馈。先读 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [行为准则](CODE_OF_CONDUCT.md)。

## 许可证

Apache-2.0，见 [LICENSE](LICENSE)。