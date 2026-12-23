/**
 * 决策成效不开模型的端到端测试（add-decision-outcomes 第 9 节）用的中枢启动器：就是 `observations-e2e-hub.ts`
 * （同一个 `runHub`、同样的日志去向，只多传一个由测试控制的假时钟；时钟起点取 `RAINDOWN_E2E_CLOCK_START`），
 * 标准输入的 `advance`、`steps`、`settle`、`deliveries` 指令与回话格式都相同（见那份文件的说明）。
 * 不是测试文件，也不是产品入口：生产启动不经过它。
 */
await import('./observations-e2e-hub.ts')

export {}
