/**
 * 叫醒地址方式的跨运行时探针（add-bot-access 3A.1，由 wake-http-runtimes.test.ts 在子进程里运行）。
 * 父进程在环境里设好代理变量（Node 另开进程级代理）后，用 Bun 和 Node 各起一次：
 * - Bun：走完整的发送器（`createWakeSender` 的试一次叫醒），地址用父进程给的原始写法，由发送器解析一次；
 * - Node：发送器依赖的 core 在 Node 下加载不了，所以直接走同一个传输函数 `postWake`，请求体与请求头
 *   由父进程用发送器同一组函数算好传进来。
 * 之后各做一次正向对照：Bun 用 `fetch`、Node 用默认的全局 Agent，请求另一个路径，证明代理设置确实生效。
 * 只打印结果码，不打印请求、响应或鉴权值。不是测试文件，不会被 bun test 收集。
 */
import * as http from 'node:http'
import { postWake } from '../../src/wake/http.ts'

interface ProbeInput {
  /** Bun 下交给发送器的地址原文。 */
  rawUrl: string
  /** Node 下直接发送的规范地址。 */
  url: string
  role: string
  body: string
  headers: Record<string, string>
  secret: string | null
  control: string
  timeoutMs: number
}

const input = JSON.parse(process.argv[2] ?? '{}') as ProbeInput
const isBun = typeof (process.versions as Record<string, string | undefined>).bun === 'string'

let result: string
if (isBun) {
  const { createWakeSender } = await import('../../src/wake/sender.ts')
  const sender = createWakeSender({
    readWake: async () => ({
      url: input.rawUrl,
      ...(input.secret === null ? {} : { authorization: 'secret://bots/hook' }),
      pickup_minutes: 15,
    }),
    due: (_role, offered) => [...offered],
    secret: () => input.secret,
    httpTimeoutMs: input.timeoutMs,
  })
  const outcome = await sender.test(input.role)
  result = outcome.status === 'done' ? outcome.result : outcome.status
} else {
  result = await postWake({
    url: new URL(input.url),
    body: input.body,
    headers: input.headers,
    timeoutMs: input.timeoutMs,
  })
}

let control = 'error'
try {
  if (isBun) {
    const res = await fetch(input.control, { method: 'POST', body: 'control' })
    await res.arrayBuffer()
    control = 'done'
  } else {
    await new Promise<void>((resolve, reject) => {
      const req = http.request(input.control, { method: 'POST' }, (res) => {
        res.resume()
        res.on('end', resolve)
      })
      req.on('error', reject)
      req.end('control')
    })
    control = 'done'
  }
} catch {
  control = 'error'
}
process.stdout.write(`${JSON.stringify({ runtime: isBun ? 'bun' : 'node', result, control })}\n`)
