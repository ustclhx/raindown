---
type: note
title: 客户破损照片附件自动压缩与 HEIC 转码规则
summary: 入站与表单上传的破损照片单张超 10MB 拒收，iPhone HEIC 自动转 JPEG，并生成 1200px 宽展示图供坐席快开
workspace: ws/desk
verified_on: 2026-10-05
aliases:
  - 工单破损照片格式限制
  - 客户传 HEIC 照片打不开怎么处理
  - 客服附件压缩规则
---
约 45% 的破损工单附件是顾客用 iPhone 拍的 `.heic` 或 9MB 超大原图，早年坐席在 Windows Chrome 里直接打不开 `.heic`。现在 `packages/mail-parser` 在落入 [[internal/desk/res-svc-attachment-store]] 前统一做四步处理：

1. **类型与大小白名单**：只收 `image/jpeg`、`image/png`、`image/webp`、`image/heic` 与 `application/pdf`（发票用），单文件超 **10MB** 或可执行后缀（`.exe`/`.zip`/`.html`）直接拦截并提示顾客压缩重传。
2. **HEIC 转换**：`heic`/`heif` 统一用 `libvips` 转为质量 85 的标准 JPEG，同时剥离顾客家庭位置的 GPS EXIF（保留拍摄时间便于核对签收后 48 小时破损时效）。
3. **双副本存储**：保存一份 2400px 清晰版供溪流物流保价理赔举证，另生成一份 1200px 缩略图供坐席端秒开浏览。
4. 两份文件均带 `retention=180d` 标签，到期自动清理。
