/**
 * "只有一个监听"（add-bot-access D1；role-network-entry "只有一个监听"）用的中枢：在子进程里按给定的数据目录
 * 启动，端口由系统分配，把端口写进 `RAINDOWN_LISTEN_PROBE_OUT`，收到 SIGTERM 后停止。不是测试文件。
 */
import { writeFileSync } from 'node:fs'
import { runHub } from '../../src/index.ts'

const home = process.env.RAINDOWN_HOME ?? ''
const out = process.env.RAINDOWN_LISTEN_PROBE_OUT ?? ''
if (home === '' || out === '') throw new Error('缺少数据目录或输出文件')
const started = await runHub({
  home,
  port: 0,
  logger: { info() {}, warn() {} },
  secrets: { watch: false },
  inbox: { watch: false, channels: [] },
})
if (!started.ok) throw new Error(started.error.code)
const hub = started.data
writeFileSync(out, String(hub.port))
await new Promise<void>((resolve) => {
  process.once('SIGTERM', () => void hub.stop().then(resolve))
})
