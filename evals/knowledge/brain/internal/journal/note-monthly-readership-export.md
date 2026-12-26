---
type: note
title: 内容站月度阅读与专栏转化数据导出说明
summary: 每月 2 号凌晨自动汇总上月 PV/UV、完读率（scroll_90）、搜索热词与商店导流点击，输出月度简报
workspace: ws/journal
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-journal/blob/main/scripts/monthly-report.ts
verified_on: 2026-10-20
aliases:
  - 茶志月报怎么导
  - 阅读量和转化率导出脚本
---
编辑组每月 2 号上午例会需要上月数据复盘，数据由脚本从 [[internal/journal/res-acct-analytics]] 与付费专栏订单视图自动拉取：

```sh
pnpm --filter @bozhou/journal-tools report:monthly --month 2026-10 --out ./reports/readership-2026-10.md
```

月报固定包含 5 张表：单篇 UV Top 15、长文 `scroll_90` 完读率排名、零结果站内搜索词 Top 20（用来反哺 [[internal/journal/note-meili-cjk-synonyms]] 同义词和下季选题）、`shop_outbound_click` 带货转化率、以及双周通讯打开率与退订率。若脚本报 `401`，检查 `secret://journal/analytics-ro-token` 是否刚轮换过。
