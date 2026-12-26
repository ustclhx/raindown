---
type: resource
resource_kind: other
title: 内容站栏目与文章受控标签词表
summary: 柏舟茶志 4 个固定栏目与产区、器型、泥料、茶类四维受控标签，禁止编辑随意造同义新标签
workspace: ws/journal
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-journal/blob/main/config/taxonomy.yaml
  - 用户确认（2026-09-30）
verified_on: 2026-09-30
aliases:
  - 文章标签词表
  - 茶志有哪些栏目
  - 内容站分类标签规范
---
早期编辑自由填标签导致站内同时出现"建窑""建阳窑""建盏"三个几乎重叠的标签页。现所有文章 `column` 与 `tags` 由 CI 按 `config/taxonomy.yaml` 校验：

- **固定栏目（单选）**：`kiln-notes`（窑口田野）、`brewing-lab`（冲泡实验）、`teaware-craft`（器物工艺）、`paid-monograph`（付费专论）。
- **四维标签（每篇选 2–5 个）**：
  - 产区：`jingdezhen`、`jianyang`、`yixing`、`dehua`、`chaozhou`、`longquan`；
  - 器型：`gaiwan`、`teapot`、`cup`、`pitcher`；
  - 泥料釉色：`zini`、`zhuni`、`duanni`、`oilspot`、`harefur`、`white-porcelain`、`celadon`；
  - 茶类：`rock-oolong`、`dancong`、`aged-white`、`puerh`、`green-tea`。

新增标签须在 PR 里同步更新 `taxonomy.yaml` 与 Meili 同义词表。*注：这是内容站文章标签，商店 SKU 编码看 [[internal/shop/res-other-sku-coding-table]]，客服工单标签看 [[internal/desk/res-other-ticket-tags]]。*
