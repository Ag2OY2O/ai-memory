# 快速开始

## 1. 选一个记忆目录

```bash
export AI_MEMORY_ROOT=/path/to/your/memory   # Windows: set AI_MEMORY_ROOT=D:\memory
```

不设则用插件自带的 `data/memory`。

## 2. 看看库里有什么

```bash
ai-memory status
ai-memory list
```

## 3. 写入一条记忆

一条记忆就是一个 Markdown 文件。FREE 格式见 [USER_GUIDE.md](USER_GUIDE.md)；也可通过蒸馏链路自动写入（需模型配置）。

## 4. 找回它

```bash
ai-memory search "部署方式"
ai-memory show <id>      # 看全文
```

## 5. 维护

```bash
ai-memory index                # 建索引（语义检索用）
ai-memory organize             # 合并相似条目 + 归档沉底条目
ai-memory verify --fix         # 体检并修复索引
```

## 6. 搬走数据

```bash
ai-memory data-path
ai-memory data-move --to /new/path
```

迁移会先加锁、等运行中的实例让路，成功后解锁；失败会停手保留原数据。

完整命令与配置见 [README.md](../../README.md) 和 [CONFIGURATION.md](CONFIGURATION.md)。