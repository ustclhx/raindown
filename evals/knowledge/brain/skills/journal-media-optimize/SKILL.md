---
name: journal-media-optimize
description: 把摄影团队交付的茶器高清原片批量转为 AVIF/WebP、剥离 GPS EXIF 并上传到内容站媒体桶
metadata:
  version: "1"
  workspace: ws/journal
---
# 器物配图批量转码与清理

摄影组交付的原图通常为 12–25MB 的高分辨率 JPEG 或 TIFF，上传到 `bozhou-journal-media` 前必须跑统一脚本处理，不要用在线压缩网站（会丢色彩配置且容易留元数据）。

## 执行步骤

```sh
pnpm --filter @bozhou/journal-tools img:opt \
  --src ./raw-batch/2026-11-jianzhan \
  --slug 2026-11-jianzhan-oilspot \
  --max-width 1600 \
  --avif-quality 62 \
  --webp-quality 78
```

脚本会自动做四件事：

1. 将色彩空间转换到 `sRGB IEC61966-2.1`，避免建盏釉面在手机 Safari 上发灰或偏青；
2. 剥离拍摄地点 GPS、相机序列号等 EXIF 字段，仅保留色彩配置文件；
3. 生成 `.avif`（主用）和 `.webp`（旧浏览器回退），正文图额外产出一张 1200px 的 `.jpg` 专供 RSS 订阅源，封面图另单独裁出 1200×630 的 `og-cover.jpg` 供社交分享卡片使用；
4. 检查输出文件体积，任何正文图超过 180KB 或封面图超过 220KB 会直接报错退出，需下调质量或裁切后重跑。
