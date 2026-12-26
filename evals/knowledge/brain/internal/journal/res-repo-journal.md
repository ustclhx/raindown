---
type: resource
resource_kind: repo
title: 内容站代码仓 bozhou-journal
summary: 基于 Astro 5 的内容站源码与 Markdown 稿件库，含排版检查、死链扫描与自动部署流水线
workspace: ws/journal
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-journal
  - 用户确认（2026-11-02）
verified_on: 2026-11-02
repo_url: https://git.bozhou-tea.example/bozhou/bozhou-journal
default_branch: main
---
`bozhou-journal` 采用 Astro 5 + MDX，稿件与代码同仓存放：

- `content/articles/`：按年份归档的公开长文；
- `content/monographs/`：付费连载专栏章节（构建时按 `preview_paragraphs` 切出免费试读段）；
- `tools/img-opt/`：器物配图转码与体积校验工具（用法见 [[skills/journal-media-optimize]]）；
- `scripts/check-typography.ts`：检查全角标点、单位空格与受控标签。

向 `main` 合并后由部署 Webhook 自动构建并刷新 CDN，发稿步骤见 [[skills/journal-issue-publish]]，Webhook 验签见 [[internal/journal/note-deploy-webhook-flow]]。
