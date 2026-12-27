/**
 * 换令牌换到一半强行停掉的中枢（add-bot-connect D7）：不是测试文件，由 `connect-crash.test.ts` 在另一个进程里跑。
 *
 * 在同一个数据目录上重新登录一次，走到 `POINT` 就以 SIGKILL 结束自己，不做任何收尾。没走到就结束时退出码 3。
 */
import { rename } from 'node:fs/promises'
import { connectRig, EXISTING, NEW } from './connect-rig.ts'

const { HOME_DIR, CODE, NOW, POINT } = process.env
if (!HOME_DIR || !CODE || !NOW || !POINT) throw new Error('缺少参数')
const at = (point: string) => {
  if (point === POINT) process.kill(process.pid, 'SIGKILL')
}
let redeeming = false
const rig = await connectRig([], [], {
  home: HOME_DIR,
  now: Number(NOW),
  startTrial: async () => {
    // 令牌表已经写完，试单还没建。
    at('login-table')
    return { ok: true }
  },
  tokenFs: {
    rename: async (from, to) => {
      if (redeeming) at('trial')
      await rename(from, to)
      if (redeeming) at('registry')
    },
  },
})
const asked = await rig.ask(CODE)
const { grant } = await rig.approve(
  asked,
  rig.service.address(CODE)?.role === null ? NEW : EXISTING,
)
redeeming = true
await rig.redeem(asked, grant)
process.exit(3)
