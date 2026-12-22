/**
 * 资源换项目的写入能力（add-reviewed-knowledge design D3）。只有 `write/api.ts` 的 `transferResource`
 * （本人的 `resource_transfer`）在写入上下文里带上它；这个模块不从包入口导出。没有它时，改一个已有条目的
 * `workspace` 一律 `validation_failed`（"换项目请用 resource transfer"）。
 */
export const OWNER_CHANGE: unique symbol = Symbol('raindown.ownerChange')
