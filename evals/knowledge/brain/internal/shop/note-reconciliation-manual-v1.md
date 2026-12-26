---
type: note
title: 旧版手工导出 CSV 做 VLOOKUP 对账备忘（已废止）
summary: 早期每天早上人工去支付后台和订单后台各导一份 CSV 用表格核对，易漏部分退款，已被自动化技能取代
workspace: ws/shop
verified_on: 2026-02-10
superseded_by: skills/shop-reconcile-daily
aliases:
  - 手工拉 CSV 对账老办法
  - 表格 VLOOKUP 核对流水旧做法
---
2025 年底至 2026 年初还没有 `shop-jobs` 自动对账脚本时，运营每天上午 10:00 登录支付后台导出前一天流水 CSV，再去商店后台导一份 `orders_paid.csv`，在电子表格里按订单号跑 `VLOOKUP` 比对金额。

这套手工办法漏查过两次部分退差价（订单号重复出现时 `VLOOKUP` 只匹配第一行），且耗时 40 分钟。现在已全面改为自动脚本与每日对账流程，见 [[skills/shop-reconcile-daily]]。
