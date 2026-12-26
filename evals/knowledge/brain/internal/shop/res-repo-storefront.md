---
type: resource
resource_kind: repo
title: 商店代码仓 bozhou-shop
summary: 柏舟茶器商店 Monorepo，包含 Next.js 店面、订单 API、后台对账脚本与数据库迁移
workspace: ws/shop
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-shop
  - 用户确认（2026-11-01）
verified_on: 2026-11-01
repo_url: https://git.bozhou-tea.example/bozhou/bozhou-shop
default_branch: main
---
`bozhou-shop` 使用 pnpm workspace 管理四个子包：

- `apps/storefront`：Next.js 15 前台店面与商品详情页；
- `apps/api`：Node 22 + Fastify 订单、库存、优惠券与支付回调接口；
- `packages/shop-jobs`：每日对账、超时关单与物流轨迹同步定时任务；
- `packages/db`：PostgreSQL 迁移脚本与查询封装。

合并到 `main` 前 CI 必跑 `pnpm lint`、`pnpm typecheck`、`pnpm test:unit` 与 Postgres 迁移干跑检查；结果单要求见 [[norms/pr-verification-note]]，分支命名遵循 [[internal/git-branch-and-tag-conventions]]。
