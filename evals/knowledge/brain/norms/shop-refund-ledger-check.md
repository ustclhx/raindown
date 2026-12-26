---
title: 商店手工退款与补差价必须核对原支付单号
summary: 后台手工发起退款或运费补差时，须核验 KestrelPay 原支付单号、剩余可退金额并填写工单号
version: 2
effective_on: 2026-09-15
owner: user
workspace: ws/shop
deliverables:
  - ops-change
aliases:
  - 手工退款怎么记账
  - 退差价操作要求
  - 商店退款流水核对
---
在商店后台发起手工退款、部分退差或运费补贴时，必须同时满足三条：

1. 核对原订单对应的 KestrelPay `pay_txn_id` 及已退累计金额，避免重复退款或超过实付总额。
2. 备注栏必须填关联客服工单号（如 `DK-2026-xxxxx`），不接受"客户要求"之类模糊说明。
3. 严禁绕过支付网关私下个人转账退款；银行卡失效无法原路退回时，须由财务走对公打款并回填凭证号。
