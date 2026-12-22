/**
 * 在设了代理环境变量的子进程里探一次（add-observations-and-triage 3.2，address-probe"设了代理环境变量"）。
 * 代理变量只设在这个子进程里，不污染测试进程（Bun 的 fetch 会沿用进程里改过的代理设置）。
 * 用法：bun probe-proxy-read.ts <地址>；只输出结果码。
 */
import { PROBE_CANCELLED, readProbe } from '../../src/probe/reader.ts'

const url = process.argv[2] ?? ''
const r = await readProbe({ url, every_minutes: 5 }, { secret: () => null })
process.stdout.write(JSON.stringify({ code: r === PROBE_CANCELLED ? 'cancelled' : r.code }))
