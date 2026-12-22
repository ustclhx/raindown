/**
 * 外部调研写入能力（add-reviewed-knowledge design D3、D6）。只有 `write/research.ts` 的写入与删除函数在写入上下文里
 * 带上它；这个模块不从包入口导出（`core/test/research-table-guard.test.ts` 只允许 research.ts 与 commit.ts 引用）。
 * 没有它时，任何身份经普通写入口写 `research/` 一律 `invalid_path`；带着它也只能动 `research/` 下的文件。
 */
export const RESEARCH_WRITE: unique symbol = Symbol('raindown.researchWrite')
