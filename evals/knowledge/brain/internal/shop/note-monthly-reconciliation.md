---
type: note
title: 商店月度财务对账与跨月退款核销步骤
summary: 每月 3 号运行 reconcile:month 汇总整月收款、KestrelPay 手续费与跨月退款挂账，输出给财务入账
workspace: ws/shop
sources:
  - task:T-2026-371
verified_on: 2026-11-05
aliases:
  - 月底财务对账怎么跑
  - 商店月度核销脚本
  - 跨月退款怎么挂账
---
日常长短款排查走每日对账（[[skills/shop-reconcile-daily]]），月底结账则在每月 **3 号 10:00**（确保上月最后一天 T+1 清算单已齐全）运行月度汇总脚本：

```sh
pnpm --filter @bozhou/shop-jobs reconcile:month --month 2026-10 --out ./reports/2026-10.xlsx
```

## 财务必看三项核对

1. **实收净额 = 订单收款 − 原路退款 − KestrelPay 手续费（0.55%）**：若渠道当月退单不退手续费，差额单列在"通道手续费净支出"页签。
2. **跨月在途退款**：上月 31 号 23:30 后发起、次月 1 号才清算的退款单，归属到清算月，脚本会在 `cross_month_refunds` 页签标出，避免两边重复扣减。
3. **破损理赔回款**：溪流物流每月 10 号打回的理赔款不走 KestrelPay，由财务单独按理赔批次号冲抵 `breakage_logistics` 科目。
