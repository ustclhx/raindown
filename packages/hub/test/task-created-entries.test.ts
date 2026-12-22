import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * 建单入口登记（add-reviewed-knowledge 第 5 节）：写 `task.created` 的每一处都要在这里登记，说明它建的是哪种任务、
 * 怎么带 `knowledge`。交付任务（本人、角色 `task_create`、批准建议、数据、定时、审查六条入口都经下面两处）必须在
 * 同步写段之前 `await` 知识快照、用 `taskKnowledgeOf` 构造并写进 `knowledge`；试单与托管任务不带。
 * 账本写入收口（`taskKnowledgeWriteProblem`）在运行时再拦一次。
 */

const ROOT = join(import.meta.dir, '..', '..')
const SCAN = ['hub/src', 'core/src', 'node/src', 'cli/src', 'mcp/src']

/** 文件 → 处数与它必须带的写法（交付任务）或说明（不带的原因）。 */
const REGISTERED: Record<string, { count: number; must?: string; why: string }> = {
  'hub/src/delivery/service.ts': {
    count: 1,
    must: 'knowledge: fixed.data',
    why: '交付服务：本人建、角色 task_create、批准任务建议',
  },
  'hub/src/delivery/hub-task.ts': {
    count: 1,
    must: 'knowledge: i.knowledge',
    why: '中枢开单：数据、定时、审查（HubTaskInput.knowledge 必填）',
  },
  'hub/src/ledger/tasks.ts': { count: 1, why: '托管任务：不带 knowledge' },
  'hub/src/principals/trial.ts': { count: 1, why: '试单：不带 knowledge' },
  'hub/src/ui/role-routes.tsx': {
    count: 1,
    must: 'knowledge: UNAVAILABLE_KNOWLEDGE',
    why: '角色页的样例说明：只写进内存里的临时账本',
  },
}

const FIX =
  '新增建单入口时：交付任务在同步写段之前 await KnowledgeSnapshots.take()，在同步段里用 taskKnowledgeOf 构造并写进 ' +
  'payload.knowledge（中枢开单改用 hubTaskCreated 并传 knowledge）；试单与托管任务不带。然后在 ' +
  'hub/test/task-created-entries.test.ts 的 REGISTERED 里登记这一处'

function files(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...files(p))
    else if (/\.tsx?$/.test(name)) out.push(p)
  }
  return out
}

/** 写 `task.created` 事件草稿的地方：`type: 'task.created',` 后面还跟着字段（单行 `{ type: 'task.created' }` 不算）。 */
const SITE = /type: 'task\.created',\s*\n/g

describe('建单入口都带 knowledge', () => {
  test('写 task.created 的每一处都已登记；交付任务的入口带 knowledge', () => {
    const found: Record<string, number> = {}
    for (const dir of SCAN) {
      for (const file of files(join(ROOT, dir))) {
        const n = (readFileSync(file, 'utf8').match(SITE) ?? []).length
        if (n > 0) found[relative(ROOT, file)] = n
      }
    }
    const problems: string[] = []
    for (const [file, n] of Object.entries(found)) {
      const reg = REGISTERED[file]
      if (!reg) problems.push(`${file} 写了 ${n} 处 task.created，没有登记。${FIX}`)
      else if (reg.count !== n)
        problems.push(`${file} 写了 ${n} 处 task.created，登记的是 ${reg.count}。${FIX}`)
    }
    for (const [file, reg] of Object.entries(REGISTERED)) {
      if (!(file in found)) problems.push(`${file} 已经不写 task.created，请把它从登记里删掉`)
      const text = readFileSync(join(ROOT, file), 'utf8')
      if (reg.must && !text.includes(reg.must))
        problems.push(`${file}（${reg.why}）没有 ${reg.must}。${FIX}`)
    }
    expect(problems).toEqual([])
  })
})
