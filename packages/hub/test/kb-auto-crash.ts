/**
 * 自动写入或退回停在某一点的中枢（add-knowledge-evolution D6、D7）：不是测试文件，由 `kb-auto-fixtures.ts` 的
 * `killedAt` 在另一个进程里跑。
 *
 * 打开临时目录里的同一个账本，用中枢同一个建议服务以 `ROLE` 提一份知识修改，或由本人退回 `REVERT`；走到 `POINT` 就以 SIGKILL 结束自己：不释放写锁、
 * 不关账本、不做任何收尾。没走到就结束时退出码 3。
 */
import { type Caller, loadPrincipal, ok } from '@raindown/core'
import type { DeliveryService } from '../src/delivery/service.ts'
import { openLedger } from '../src/index.ts'
import { knownSecretRedactor } from '../src/ledger/scrub.ts'
import { createSuggestionService } from '../src/suggestions/service.ts'

const { HOME_DIR, LEDGER, ROLE, REVERT, POINT, BODY } = process.env
if (!HOME_DIR || !LEDGER || !POINT || !BODY) throw new Error('缺少参数')
const service = createSuggestionService({
  ledger: await openLedger(LEDGER),
  home: HOME_DIR,
  // 知识修改用不到交付服务。
  delivery: {} as DeliveryService,
  principals: (id) => loadPrincipal(HOME_DIR, id),
  registeredSecrets: knownSecretRedactor((t) => t),
  interrupt: (p) => {
    if (p === POINT) process.kill(process.pid, 'SIGKILL')
  },
})
if (REVERT) await service.revert(REVERT, JSON.parse(BODY))
else {
  const principal = await loadPrincipal(HOME_DIR, ROLE ?? '')
  if (!principal.ok) throw new Error('没有这个角色')
  const caller = { kind: 'role', principal: principal.data } as Extract<Caller, { kind: 'role' }>
  await service.create(caller, JSON.parse(BODY), async () => ok(caller))
}
process.exit(3)
