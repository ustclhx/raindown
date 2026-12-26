---
type: resource
resource_kind: other
title: 客服工单问题分类标签清单
summary: 客服台 5 大类 26 个受控工单标签（破损、物流、釉色工艺、支付发票、退换货），用于自动派单与周报归因
workspace: ws/desk
sources:
  - https://docs.bozhou-tea.example/desk/ticket-tags-v2
  - 用户确认（2026-04-22）
verified_on: 2026-04-22
aliases:
  - 工单标签怎么打
  - 客服问题分类表
---
每张工单分诊时必须打 1 个主标签（决定自动派往哪个技能组与周报归因），最多加 2 个副标签：

1. **破损与包装（`breakage/*`）**：`breakage/transit`（运输碎裂，默认 P1）、`breakage/chip`（局部磕口）、`breakage/wrong-item`（错发/漏发）。
2. **物流履约（`shipping/*`）**：`shipping/delayed-72h`（超 72 小时未揽收）、`shipping/stuck`（中转停滞）、`shipping/address-change`（未出库改址）。
3. **釉色与工艺（`craft/*`）**：`craft/glaze-diff`（窑变斑纹差异咨询）、`craft/defect`（明确缩釉/惊裂/漏水）、`craft/care`（开壶养护咨询）。
4. **支付与发票（`billing/*`）**：`billing/dup-charge`（重复扣款/掉单，默认 P1）、`billing/refund-status`（催退款进度）、`billing/fapiao`（开票与红冲）、`billing/paywall-sync`（茶志付费专栏解锁异常）。
5. **退换与客诉（`return/*`）**：`return/15d-no-reason`（15 天无理由）、`return/vip-bulk`（茶馆大客户批量售后）、`return/column-refund`（专栏退费）。

*注：这是客服工单标签，不要与商店 SKU 编码（[[internal/shop/res-other-sku-coding-table]]）或内容站文章标签（[[internal/journal/res-other-article-taxonomy]]）混用。*
