---
name: feature-plan
description: 出一份功能方案：两个人各写一份，合成一稿，再找人复核
---

先弄清要解决谁的什么问题，再写方案。

```yaml raindown-run
kind: feature-plan
reads: [internal/product-scope]
steps:
  - id: draft
    post: writer
    do: 独立写一份方案，写明没把握的地方
    copies: 2
    different_models: true
    gives:
      - { name: plan, label: 方案, type: doc, required: true }
  - id: merge
    post: lead
    do: 把几份合成一稿，写明取了谁的、舍了什么、为什么
    after: [draft]
    gives:
      - { name: plan, label: 合成的方案, type: doc, required: true }
      - { name: choices, label: 取舍, type: text }
  - id: check
    post: reviewer
    do: 复核这一稿，有必须改的就退回，逐条写清
    after: [merge]
    reads: [internal/review-points]
    not_by: [merge]
    other_model: [merge]
    gives:
      - { name: verdict, label: 结论, type: choice, options: [通过, 要改], required: true }
      - { name: must, label: 必须改的, type: text }
    back: { when: { verdict: 要改 }, max: 2 }
result: merge
```
