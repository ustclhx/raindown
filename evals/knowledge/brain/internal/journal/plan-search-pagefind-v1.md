---
type: plan
title: 旧版内容站前端 Pagefind 静态检索计划（已废止）
summary: 早期在静态构建阶段生成浏览器端分片索引，因中文字词切分弱且文章破 600 篇后体积过大已放弃
workspace: ws/journal
sources:
  - task:T-2026-072
  - 用户确认（2026-03-08）
verified_on: 2026-03-08
superseded_by: internal/journal/plan-search-meili-rollout
aliases:
  - Pagefind 静态搜索旧计划
  - 旧版浏览器端索引方案
---
2026 年初文章只有 200 多篇时，内容站计划完全不维护搜索后端，构建时直接用 Pagefind 生成前端静态分片并传到 CDN。

实测到 600 篇长文后，分片总大小超过 18MB，手机端搜"朱泥 水平壶"常需下载 1.4MB 索引块耗时超 2 秒，且无法配置茶器俗称同义词。2026-10 已全面改为服务端 Meili 检索，本计划作废，以 [[internal/journal/plan-search-meili-rollout]] 为准。
