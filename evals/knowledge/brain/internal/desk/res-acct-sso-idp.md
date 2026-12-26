---
type: resource
resource_kind: account
title: 客服坐席企业单点登录（OIDC）配置
summary: 柏舟客服台接入公司统一身份源的 OIDC 应用配置，按部门角色组映射一线坐席、主管与只读研发权限
workspace: ws/desk
sources:
  - https://id.bozhou-tea.example/apps/bozhou-desk
  - 用户确认（2026-06-14）
verified_on: 2026-06-14
protocol: OIDC
idp: id.bozhou-tea.example
aliases:
  - 客服后台怎么登录
  - desk SSO 角色映射
  - 坐席离职怎么停权限
---
客服台不自建本地账号密码，全部坐席和研发均经企业身份源 `id.bozhou-tea.example`（OIDC + MFA）登录（与商店短信登录、内容站魔法链接/Passkey 各自独立）。

## 角色组映射

- `desk-agents` → 一线坐席（可回复工单、直退 ≤ 300 元、发常规补偿券）；
- `desk-leads` → 客服主管（可审批 301–1500 元退款、改 Macro 模板、导 CSAT 周报、加 `legal-hold`）；
- `desk-eng-ro` → 值班研发只读（可看脱敏升级单与排查日志，不可直接给客户发回复或发起退款）。

员工离职或调岗在企业身份源禁用后，客服台会话在 **5 分钟内** 经 Back-Channel Logout 强制失效。客户端密钥见 `secret://desk/oidc-client-secret`。
