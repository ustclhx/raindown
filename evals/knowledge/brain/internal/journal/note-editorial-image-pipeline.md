---
type: note
title: 内容站长文配图处理与命名规范
summary: 茶志文章配图保留自然光场景色调、不加水印，按序号与语义命名后统一走 img:opt 脚本转 AVIF/WebP
workspace: ws/journal
verified_on: 2026-09-28
aliases:
  - 茶志配图命名规则
  - 内容站图片要不要加水印
---
与商店纯白底加水印的商品图（[[internal/shop/note-product-image-pipeline]]）不同，柏舟茶志的文章配图强调窑口现场感与真实冲泡汤色：

- **色彩与风格**：保留自然光与木桌/茶席环境，**不抠白底、不加角落水印**（避免破坏长文阅读观感）；但必须在 `img:opt` 转码时统一转到 sRGB，防止手机端 P3 广色域偏色。
- **文件命名**：统一小写英文与连字符，格式 `<两位数序号>-<内容简词>`，例如 `01-kiln-mouth-woodfire.avif`、`02-teacup-glaze-macro.avif`，禁止中文文件名和空格。
- **尺寸与体积**：封面 16:9（1600×900，≤220KB），正文图宽 ≤1600px（≤180KB），合规要求见 [[norms/journal-image-size-cap]]，命令行用法见 [[skills/journal-media-optimize]]。
