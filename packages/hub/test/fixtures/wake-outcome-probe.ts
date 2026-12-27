/**
 * 叫醒地址方式的结果探针（add-bot-connect 5.2，由 wake-http-runtimes.test.ts 在 Bun 与 Node 子进程里各跑一次）：
 * 对每个地址发一次，打印结果码和"请求有没有整个交出去"。不是测试文件，不会被 bun test 收集。
 */
import { postWake } from '../../src/wake/http.ts'

const urls = JSON.parse(process.argv[2] ?? '[]') as string[]
const results: [string, boolean][] = []
for (const url of urls) {
  let sent = false
  const result = await postWake({
    url: new URL(url),
    body: '{}',
    headers: { 'Content-Type': 'application/json' },
    timeoutMs: 1000,
    onSent: () => {
      sent = true
    },
  })
  results.push([result, sent])
}
process.stdout.write(JSON.stringify(results))
