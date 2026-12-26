---
type: resource
resource_kind: service
title: 内容站 Meili 全文检索实例
summary: 为柏舟茶志 640 余篇图文提供中文分词、茶器同义词映射与毫秒级片段高亮的独立检索服务
workspace: ws/journal
sources:
  - https://search.meili-mock.example/docs/v1.10
  - 用户确认（2026-10-22）
verified_on: 2026-10-22
endpoint: https://journal-search.internal.bozhou-tea.example
index_name: articles_v2
aliases:
  - 内容站搜索服务
  - 茶志 Meili 实例
  - 文章全文检索接口
---
内容站检索实例与商店商品搜索（[[internal/shop/res-svc-shop-search]]）完全独立，只索引 `journal.bozhou-tea.example` 已发布的公开文章与付费专栏免费试读段（付费正文不进入公开索引，防止通过搜片段绕过付费墙）。

- **索引结构**：主索引 `articles_v2`，可检索字段按权重排序：`title` > `subtitle` > `tags` > `summary` > `body_plain`。
- **更新方式**：`bozhou-journal` 每次合并 `main` 后自动执行增量同步，每周日凌晨 03:00 执行全量重建并校对同义词词典（[[internal/journal/note-meili-cjk-synonyms]]）。
- **查询性能**：当前单次检索 P95 耗时 18ms，公网经 `/api/search` 只读代理访问，管理写密钥存放在 `secret://journal/meili-admin-key`。
