# 发布流程

## 版本策略

语义化版本。预发布用 `rc` 后缀；标签 `latest` 代表当前主推版本。版本变更写入 [CHANGELOG.md](../../CHANGELOG.md)。

## 发布步骤

1. 确认 `tsc` 与全量测试通过。
2. 更新 `package.json` 的 `version`，同步 CHANGELOG。
3. 重新构建 `lib/`（`pnpm build`）。
4. `npm pack --dry-run` 检查文件清单与包内代码。
5. 发布到 npm；预发布版本需显式指定 `--tag`（如 `rc`）。
6. 如需让 `latest` 指向预发布版本，用 `npm dist-tag add <pkg>@<ver> latest`。
7. 推送 Git 标签/分支，确认远端与本地一致。

## 发布后验证

```bash
npm view @ag2o/ai-memory dist-tags --registry=https://registry.npmjs.org --prefer-online
```

注意 npm 本地缓存可能短暂返回旧标签，`--prefer-online` 或直接查 registry API 更可靠。

## 已知发布坑

- `bin` 路径不要带 `./` 前缀，否则 npm 会静默删掉命令入口。
- 构建脚本白名单写在 `pnpm-workspace.yaml`，不是 `package.json`（pnpm 12 已不读后者）。

详见 [lessons-learned/](../lessons-learned/)。