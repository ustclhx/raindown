/**
 * 预探用的中枢启动器（add-bot-access 2.10）：与 `raindown hub start` 一样按 `RAINDOWN_HOME` 启动中枢，
 * 只多打开网络入口的诊断记录，写到 `RAINDOWN_ENTRY_TRACE` 指的文件（每个 `/v1/mcp` 请求一行，追加写，
 * 两家客户端之间可以清空文件当作清零）。记录只有：方法名（固定枚举，未知方法记 other）、状态码、机器码、
 * 是否带 Origin、读到的请求体字节数，以及 tools/list 的工具集合是否等于预期集合（布尔值）；不记请求原文、凭据和工具名。
 *
 * 诊断记录只能这样由测试夹具注入：生产启动（`raindown hub start`）构造中枢时不传 `mcpEntry`，
 * 也没有任何环境变量或配置能打开它（`mcp-entry-trace-off.test.ts` 守着）。不是测试文件。
 */
import { appendFileSync } from 'node:fs'
import { resolveRaindownHome, roleSessionToolNames } from '@raindown/core'
import { runHub } from '../../src/index.ts'

const file = process.env.RAINDOWN_ENTRY_TRACE ?? ''
if (file === '') throw new Error('缺少 RAINDOWN_ENTRY_TRACE')
const expected = [...roleSessionToolNames([])].sort().join('\n')
const home = resolveRaindownHome(process.env)
const started = await runHub({
  home,
  logger: { info: console.error, warn: console.error },
  mcpEntry: {
    trace: (r) => {
      const line = {
        at: new Date().toISOString(),
        method: r.method,
        status: r.status,
        ...(r.code === undefined ? {} : { code: r.code }),
        has_origin: r.has_origin,
        ...(r.body_bytes === undefined ? {} : { body_bytes: r.body_bytes }),
        ...(r.tool_names ? { tools_match: [...r.tool_names].sort().join('\n') === expected } : {}),
      }
      appendFileSync(file, `${JSON.stringify(line)}\n`)
    },
  },
})
if (!started.ok) {
  console.error(`error: ${started.error.code} ${started.error.message}`)
  process.exit(1)
}
const hub = started.data
process.stderr.write(`中枢监听于 ${hub.url}（网络入口诊断记录已打开）\n`)
await new Promise<void>((resolve) => {
  const stop = () => void hub.stop().then(resolve)
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
})
