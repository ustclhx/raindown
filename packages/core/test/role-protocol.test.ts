import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { ENDPOINTS, jsonSchemas, ROLE_CLIENT_PROTOCOL } from '../src/index.ts'

/**
 * 角色收发的格式和约定版本一起变（`ROLE_CLIENT_PROTOCOL`）：中枢升级后，使用者的工具起的本机连接还是旧进程，
 * 格式变了版本没变，它会把已经写成的领取、交付当成失败。这里记着这一版的格式摘要，格式变了测试就提醒。
 */
// 7 之后加的几项只改摘要、不加版本：`task_list` 的 `chats`，总入口那一包的 `rule`，和请求里写明收得懂它们的同名项。
// 旧进程不会在请求里写，也就收不到，不会读错；加一会让所有开着的会话都得重开。
// 历史里的文字放宽长度（`shownSchema`）也只改摘要：遮蔽后超过写入上限的那几条，中枢原来就报错、谁也读不到，
// 放宽后旧进程仍读不了它们，别的一条不变。
// 总入口一次给自己接几张的回执（`tasks`）也只改摘要：上报时写明收得懂（同名一项）才给；没写的在写之前就退回，
// 不会写成了却读不懂。一次只接一张的回执原样不变。
// 总入口的 `playbook`、`task_list` 的 `runs` 和 `playbooks`、按运行编号读，也只改摘要：旧进程的清单里没有 `playbook`，
// 请求里也不会写收得懂 `runs`，拿不到运行的编号。
const RECORDED = { version: '9', digest: '0c83c64e076a5817' }

/** 这几个接口给角色的响应另有一份，在 `role/` 下。 */
const OWN_RESPONSE = new Set(['tasks-list', 'tasks-show', 'tasks-claim', 'delivery-tasks-create'])

/** 说明文字不影响收发，去掉再算。字段恰好叫 description、title 的是对象，留着。 */
const shape = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(shape)
  if (v === null || typeof v !== 'object') return v
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k, x]) => !(['$id', 'title', 'description'].includes(k) && typeof x === 'string'))
      .map(([k, x]) => [k, shape(x)]),
  )
}

test('角色收发的格式变了，约定版本要跟着加一', () => {
  const all = jsonSchemas()
  const names = Object.entries(ENDPOINTS).flatMap(([name, def]) =>
    def.role === 'scoped' ? [name] : [],
  )
  const files = [
    ...Object.keys(all).filter((f) => f.startsWith('role/')),
    ...names.flatMap((n) => [
      `protocol/${n}.request.schema.json`,
      ...(OWN_RESPONSE.has(n) ? [] : [`protocol/${n}.response.schema.json`]),
    ]),
  ]
    .filter((f) => all[f] !== undefined)
    .sort()
  // 正向对照：领取、上报都算在内。
  expect(files).toContain('role/task-claim.schema.json')
  expect(files).toContain('protocol/tasks-report.response.schema.json')
  const digest = createHash('sha256')
    .update(JSON.stringify(files.map((f) => [f, shape(all[f])])))
    .digest('hex')
    .slice(0, 16)
  if (digest !== RECORDED.digest || ROLE_CLIENT_PROTOCOL !== RECORDED.version) {
    throw new Error(
      `角色收发的格式或版本变了（摘要 ${digest}，版本 ${ROLE_CLIENT_PROTOCOL}）。把 packages/core/src/ledger/protocol.ts 的 ROLE_CLIENT_PROTOCOL 加一，再把这里的 RECORDED 改成新的版本和摘要；旧进程收不到的改动（见那里的说明）只改摘要`,
    )
  }
})
