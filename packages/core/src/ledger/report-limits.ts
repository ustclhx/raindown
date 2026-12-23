/**
 * 日报与成效共用的上限，单独放在不引用其他模块的文件里：`outcomes/tally.ts` 要用它，
 * 而日报载荷（observation-events）又要引用成效事件（outcome-events → outcomes/tally），从同一处取会循环引用。
 */

/** 日报每个数据源、成效每天最多列几段空档。 */
export const REPORT_GAPS_MAX = 5
