---
type: resource
resource_kind: service
title: 商店订单与库存主库 PostgreSQL 16
summary: 承载 orders、inventory_ledger、refunds 核心交易表的 PostgreSQL 16 主从集群配置
workspace: ws/shop
sources:
  - https://infra.bozhou-tea.example/db/shop-pg-prod
  - 用户确认（2026-11-14）
verified_on: 2026-11-14
engine: PostgreSQL 16.4
region: cn-east-1
aliases:
  - 商店数据库配置
  - 订单主库连接池
  - shop pg 慢查询阈值
---
商店核心交易库采用一主一从（同步复制）加一台异步只读报表副本，应用经 PgBouncer 事务级连接池访问，最大后端连接数 180，单应用实例池上限 20。

- **连接串与权限**：应用读写账号存放在 `secret://shop/pg-app-dsn`；日常排查与对账脚本一律连只读副本（`secret://shop/pg-ro-dsn`），禁止把大报表查询打到主库。
- **慢查询日志**：`log_min_duration_statement = 200ms`，同时开启 `pg_stat_statements`；查询变慢时按 [[skills/sql-slow-query-triage]] 排查。
- **备份与恢复**：持续 WAL 归档至异地对象存储，支持过去 14 天任意时间点恢复，演练记录见 [[internal/pg-backup-and-restore-drill]]。
- **锁超时**：应用默认会话 `statement_timeout = 15s`，DDL 迁移严格遵守 [[norms/db-migration-backward-compat]] 的 `lock_timeout = '3s'`。
