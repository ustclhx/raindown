---
title: 数据库结构变更必须向后兼容
summary: 线上 PostgreSQL 表结构修改遵循先扩后缩，禁止在单次发布里直接删列、改列名或加长时间锁表约束
version: 3
effective_on: 2026-03-15
owner: user
deliverables:
  - code-change
aliases:
  - 数据库改表规范
  - PostgreSQL migration 规则
  - 线上 DDL 不能锁表
  - 删列怎么分两步发
---
线上 PostgreSQL 的 DDL 变更必须兼容上一版本应用代码，确保灰度与回滚期间不报错：

1. 改名或删字段分两轮发版：第一轮先加新列并双写回填，确认旧代码全部下线后再由第二轮迁移删旧列。
2. 大表（超过 50 万行）建索引一律使用 `CREATE INDEX CONCURRENTLY`，加非空约束先加 `NOT VALID` 再 `VALIDATE CONSTRAINT`。
3. 迁移脚本必须带 `SET lock_timeout = '3s'`，拿不到锁立刻失败，禁止堵死在线交易。
