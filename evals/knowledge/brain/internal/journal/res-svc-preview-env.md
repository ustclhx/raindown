---
type: resource
resource_kind: service
title: 内容站稿件预览环境 preview-journal.bozhou-tea.example
summary: 按 PR 编号自动部署临时静态预览站点，供编辑校对排版、图片与付费墙切分效果
workspace: ws/journal
sources:
  - https://infra.bozhou-tea.example/envs/preview-journal
  - 用户确认（2026-07-05）
verified_on: 2026-07-05
url: https://preview-journal.bozhou-tea.example
---
在 `bozhou-journal` 打开或更新 PR 后，CI 会在约 90 秒内把构建产物部署到 `https://pr-123.preview-journal.bozhou-tea.example`（其中 `123` 为对应 PR 编号），并在 PR 下方贴出预览链接。

- **访问限制**：统一要求基础登录口令（存放在 `secret://journal/preview-basic-auth`）且强制返回 `X-Robots-Tag: noindex, nofollow`，防止未发稿件被搜索引擎提前抓走。
- **清理周期**：PR 合并或关闭后 24 小时自动删除对应预览目录；未合并的草稿 PR 预览最长保留 14 天。
- **注意**：预览环境连的是只读测试 Meili 索引，在预览页里搜索不会搜到当前 PR 尚未合并的新文章。
