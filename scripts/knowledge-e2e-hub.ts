/**
 * 知识库不开模型的端到端测试（add-reviewed-knowledge 第 10 节）用的中枢启动器。不是测试文件，也不是产品入口。
 *
 * 两种用法：
 *
 * - 缺省：就是 `observations-e2e-hub.ts`——同一个 `runHub`、同样的日志去向，只多传一个由测试控制的假时钟；
 *   标准输入的 `advance`、`settle` 指令与回话格式都相同（见那份文件的说明）。
 * - `RAINDOWN_E2E_KB_CRASH=<中断点>`：扮演"批准知识差异做到一半停机的中枢"。中枢必须已经停了；这里打开同一个账本，
 *   用中枢同一个建议服务（`createSuggestionService`）批准 `RAINDOWN_E2E_KB_SUGGESTION`（指纹取
 *   `RAINDOWN_E2E_KB_FINGERPRINT`），走到中断点时用建议服务现成的中断替身（`interrupt`，design D5"中断点逐点有测试"）
 *   以 SIGKILL 结束自己：不释放写锁、不关账本、不做任何收尾，只模拟进程被强杀。之后测试照常起真正的中枢补完。
 *   没走到中断点就结束时退出码 3（测试据此判失败）。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EMPTY_INBOX_CONFIG, loadPrincipal, raindownPaths } from '../packages/core/src/index.ts'
import type { DeliveryService } from '../packages/hub/src/delivery/service.ts'
import { openLedger } from '../packages/hub/src/index.ts'
import { knownSecretRedactor } from '../packages/hub/src/ledger/scrub.ts'
import type { KbApproveHubPoint } from '../packages/hub/src/suggestions/kb-diff.ts'
import { createSuggestionService } from '../packages/hub/src/suggestions/service.ts'

const point = process.env.RAINDOWN_E2E_KB_CRASH as KbApproveHubPoint | undefined

if (point === undefined) {
  await import('./observations-e2e-hub.ts')
} else {
  const home = process.env.RAINDOWN_HOME
  const id = process.env.RAINDOWN_E2E_KB_SUGGESTION
  const fingerprint = process.env.RAINDOWN_E2E_KB_FINGERPRINT
  if (!home || !id || !fingerprint) throw new Error('缺少临时数据目录、建议编号或指纹')
  const ledger = await openLedger(raindownPaths(home).ledgerDb)
  const service = createSuggestionService({
    ledger,
    home,
    // 知识差异的批准不建任务，用不到交付服务。
    delivery: {} as DeliveryService,
    principals: (pid: string) => loadPrincipal(home, pid),
    registeredSecrets: knownSecretRedactor((t) => t),
    levels: () => EMPTY_INBOX_CONFIG,
    interrupt: (p) => {
      if (p === point) {
        writeFileSync(join(home, 'crash-point'), p)
        process.kill(process.pid, 'SIGKILL')
      }
    },
  })
  const r = await service.approve(id, { fingerprint })
  process.stdout.write(`${r.ok ? 'approved' : r.error.code}\n`)
  process.exit(3)
}
