---
type: note
title: 全公司 Git 分支命名、发版 Tag 与 Hotfix 合回约定
summary: 三个仓库统一使用 main 主干开发，feat/fix/hotfix 分支前缀；商店与客服按语义版本打标、内容站只打里程碑标签，热修须 24 小时内合回 main
sources:
  - 用户确认（2026-09-12）
verified_on: 2026-09-12
aliases:
  - Git 分支怎么命名
  - 发版 tag 格式
  - hotfix 怎么合回主干
---
`bozhou-shop`、`bozhou-journal`、`bozhou-desk` 三个代码仓遵守同一套分支与发版标签约定：

- **分支命名**：新功能 `feat/<短描述>`、缺陷修复 `fix/<短描述>`、生产紧急止血 `hotfix/<inc-编号>-<短描述>`；禁止直接往 `main` 强推。
- **发版标签**：商店与客服台每次生产部署打 `v<主>.<次>.<修订>` 标签（如 `v2.14.3`）；内容站因每次合稿即自动部署，不按次打 tag，仅在改版大节点打 `site-2026-q4` 里程碑标。
- **Hotfix 合回**：从线上当前 tag 切出 `hotfix/*` 发版止血后，**必须在 24 小时内**开 PR 合并回 `main` 并补一条回归测试，避免下一次常规发布把刚修好的线上问题重新覆盖回来。
