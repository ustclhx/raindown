---
title: 内容站文章配图须压缩并控制在首屏体积上限内
summary: 文章内插图上传前须经转码脚本压缩，单张成品不超 180KB，封面首屏图不超 220KB
version: 2
effective_on: 2026-08-20
owner: user
workspace: ws/journal
deliverables:
  - content-publish
---
所有进入 `bozhou-journal-media` 的文章配图，发布前必须先跑转码脚本生成 AVIF 与 WebP，并核对体积：

- 正文插图单张 AVIF 不超过 180KB，宽度上限 1600px；封面首屏大图不超过 220KB。
- 一篇长文首屏可见区域的图片总流量不超过 450KB，其余图片必须带 `loading="lazy"`。
- 禁止直接上传相机导出的 8MB 原图或保留 GPS 拍摄坐标的 EXIF 信息。
