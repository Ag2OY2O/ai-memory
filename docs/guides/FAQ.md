# 常见问题

## 记忆会被删除吗？

不会。用不到的沉底、归档，但文件仍在。

## 没装向量库还能用吗？

能。自动退回纯 BM25 关键词检索。向量是 optional dependency。

## 为什么搜 `Changelogs` 找不到 `Changelog`？

词干归一覆盖常见复数/词形（`changelogs → changelog`），所以通常能找到。但真正的拼写错误（如 `changelogx`）没有编辑距离容错。见 [LIMITATIONS.md](../LIMITATIONS.md)。

## 适用条件（applicability）会参与检索吗？

会。与查询有词交集时不降权；零交集且带强限定词（仅/只/必须/限）时乘 0.4，否则乘 0.75。**只降权不排除**，不匹配的记忆仍可能出现在结果里。

## 数据目录能搬吗？

能。`ai-memory data-move --to <新目录>` 会加锁迁移；失败停手保留原数据并记日志。

## 本地模型怎么配？

把 provider 的 baseUrl 指向本机 OpenAI 兼容接口，apiKey 留空，角色指向该 provider。见 [CONFIGURATION.md](CONFIGURATION.md)。

## 作为 DSH 插件为什么没界面？

适配层与顶栏挂载依赖宿主内核版本；当前以 CLI 独立使用为主。见 [COMPATIBILITY.md](COMPATIBILITY.md)。