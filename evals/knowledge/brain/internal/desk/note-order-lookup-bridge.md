---
type: note
title: 客服台查询商店订单快照接口说明
summary: 坐席工作台侧栏经只读内网桥接接口拉取商店订单、物流轨迹与 KestrelPay 状态，限频 20 QPS 且自动脱敏
workspace: ws/desk
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-desk/blob/main/docs/shop-bridge.md
verified_on: 2026-10-14
aliases:
  - 客服怎么查商店订单
  - order lookup 接口限频
---
客服台不直连商店订单主库，而是通过只读内网接口 `https://shop-bridge.internal.bozhou-tea.example/v1/orders` 查询订单与物流快照，鉴权使用服务间短期令牌（`secret://desk/shop-bridge-token`）。

- **支持查法**：按精确 `order_no`、快递单号 `waybill_no` 或客户注册手机号哈希查询，返回商品 SKU、实付金额、优惠券明细、KestrelPay 交易号、已退金额与最近 10 条溪流物流节点。
- **限频与超时**：全局限频 **20 QPS**，单次请求超时 **2.5 秒**；商店侧不可用时工单主界面的收发邮件功能不受影响，仅右侧栏提示"订单快照暂不可用，请稍后刷新"。
- **脱敏**：收件手机号默认只返回前 3 后 4 位；只有一线坐席点"查看完整收件信息（记审计日志）"才会拉取明文用于核对改址。
