---
type: note
title: 早期本地打包后 rsync 传静态文件的发布笔记（已废止）
summary: 2025 年底曾由编辑本机 astro build 后用 rsync 推到源站再手动清缓存，因易漏清缓存已停用
workspace: ws/journal
verified_on: 2026-01-22
superseded_by: skills/journal-issue-publish
---
内容站刚搭起来时还没有自动化部署流水线，发文章需要编辑在自己电脑上跑 `pnpm build`，再 `rsync -avz --delete dist/ origin:/var/www/journal/`，最后登录旧 CDN 后台点全站刷新。

这套做法两次因为编辑本地 Node 版本不一致导致构建产物缺样式文件，而且经常忘记跑图片压缩和缓存刷新。现已全面切换为 Git PR 合并自动部署，请按 [[skills/journal-issue-publish]] 操作。
