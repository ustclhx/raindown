---
type: resource
resource_kind: service
title: 内容站图文对象存储桶 bozhou-journal-media
summary: 存放文章配图成品（AVIF/WebP/RSS 用 JPEG）与摄影归档原片的对象存储桶配置
workspace: ws/journal
sources:
  - https://infra.bozhou-tea.example/storage/bozhou-journal-media
  - 用户确认（2026-10-20）
verified_on: 2026-10-20
bucket: bozhou-journal-media
region: cn-east-1
---
`bozhou-journal-media` 分为两个顶层前缀，实行不同的访问控制与备份周期：

- `public/articles/<yyyy-mm>/<slug>/`：经 [[skills/journal-media-optimize]] 转码后的 AVIF、WebP 与 RSS 专用 JPEG，通过 `media.bozhou-tea.example` 公开只读访问，防盗链允许空 Referer（兼容 RSS 阅读器）和 `*.bozhou-tea.example`。
- `archive/raw-shoots/<yyyy>/<shoot-id>/`：摄影师交付的高清未压缩原片（私有读写，不对外暴露），进入冷存储并保留 5 年（详见 [[internal/journal/note-media-backup-policy]]）。

上传凭据存在 `secret://journal/media-bucket-rw`，仅授予编辑工具脚本与 CI 使用，严禁把商店白底商品图放进本桶。
