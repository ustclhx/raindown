---
name: shop-reconcile-daily
description: 商店每日支付渠道（KestrelPay）与本地订单账目的自动核对、差异分类及挂账处理流程
metadata:
  version: "2"
  workspace: ws/shop
  aliases: 每天对账怎么做、KestrelPay 账单核对、支付长短款排查、日常对账步骤
---
# 商店每日对账操作

每天上午 09:30 自动任务会拉取 KestrelPay 昨日（T-1）清算单并与 `orders`、`refunds` 表比对；若定时任务告警或差异条数大于 0，运营与值班研发按下面步骤和 `checklist.md` 处理。

## 运行核对脚本

```sh
pnpm --filter @bozhou/shop-jobs reconcile:daily --date 2026-11-20
```

脚本会输出三类差异明细并写入 `reconcile_runs` 表：

- **渠道有、本地无（掉单/回调失败）**：先用 `pay_txn_id` 查网关日志，确认是回调超时未重试还是验签失败；核实无误后调用补单命令 `reconcile:replay-txn`，切勿手动改库状态。
- **本地已付、渠道无（状态误写）**：极少见，通常发生在预发配置误连或手工改单；立即冻结发货并升级 P1。
- **金额不符（多为部分退款跨日结算）**：查退款发起时间是否在昨日 23:50 之后，跨日退款记入"在途挂账"，次日自动平账；超过 2 天未平则拉财务核查手续费扣减。

完成后在工单里登记本次 `run_id` 与差异闭环结论。手工拉 CSV 用表格比对的老做法已停用。
