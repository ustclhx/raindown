/**
 * 故意失败的夹具（add-bot-access 5.2 验收后修改，由 role-config-network.test.ts 在子进程里运行）：
 * 凭据文件放在名字里带运行时标记的目录里，所以 `raindown role config --network` 的输出里有这个标记；
 * 按测试的写法（先算布尔值再断言）做一次比较并故意写错期望。父进程断言它确实失败，且四路输出和异常栈里没有标记。
 * 不是测试文件，不会被 bun test 收集。
 */
import { expect } from 'bun:test'
import { runConfig, setupNetworkEnv } from '../role-config-network-helpers.ts'

const marker = process.env.RAINDOWN_LEAK_PROBE_MARKER ?? ''
if (marker === '') throw new Error('缺少标记')
const env = await setupNetworkEnv(`rd demo ${marker}`)
try {
  const r = await runConfig(
    'role',
    'config',
    'aa',
    '--tool',
    'claude',
    '--network',
    '--credential-file',
    env.cred,
  )
  // 正向对照：标记确实进了输出，否则这个夹具证明不了什么。
  if (!r.all.includes(marker)) {
    console.error('夹具没有把标记带进输出')
    process.exit(3)
  }
  // 故意写错：人读输出不可能是这几个字，比较一定失败。
  expect(r.human === '故意写错的期望').toBe(true)
} finally {
  await env.stop()
}
