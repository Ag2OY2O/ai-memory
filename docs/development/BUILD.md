# 构建

## 构建命令

```bash
pnpm install
pnpm build     # tsc -p tsconfig.json
```

产物在 `lib/`，包含 JS 和类型声明。npm 包发布的是 `lib/` 而不是 `src/`。

## 注意

- 改了 `src/` 后必须重新构建，否则发布包里还是旧代码。
- `lib/` 在 `.gitignore` 里，不进 Git；发布前确认本地已构建且产物包含最新改动。
- 用 `npm pack --dry-run` 检查包内容是否完整。

## 验证构建产物

```bash
npm pack --dry-run
grep -rl '<新加的函数名>' lib/
```

第二步确认新代码确实进了产物，避免「发布成功但用户拿到旧功能」。