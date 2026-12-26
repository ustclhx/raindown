---
type: plan
title: 内容站全文检索迁至 Meili 独立实例计划
summary: 用服务端 Meili 检索取代前端静态分片索引 Pagefind，支持茶器中文同义词与毫秒级检索
workspace: ws/journal
sources:
  - task:T-2026-310
  - 用户确认（2026-10-15）
verified_on: 2026-10-15
aliases:
  - 内容站搜索升级计划
  - Meili 替换 Pagefind 方案
---
文章突破 600 篇后，旧版前端 Pagefind 静态索引体积膨胀至 18MB 且不支持"建盏 / 天目碗""盖碗 / 三才杯"等茶器同义词映射，因此全面迁移至服务端 [[internal/journal/res-svc-journal-search]]。

## 实施节点

- **2026-09-18**：部署独立 Meili 实例并导入中文词典与茶器同义词表（[[internal/journal/note-meili-cjk-synonyms]]）。
- **2026-10-05**：在 `bozhou-journal` CI 合并流程末尾加入索引推送步骤（`pnpm search:reindex`），新文上线 2 分钟内可搜到。
- **2026-10-12**：前台搜索框切流至 `/api/search` 代理接口，移除构建产物中的 `_pagefind/` 目录，单次构建时长从 4 分 10 秒降到 1 分 50 秒。

本计划已取代 [[internal/journal/plan-search-pagefind-v1]]。
