import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '../packages/core/src/index.ts'
import { specPage } from '../packages/hub/test/brain-pages.ts'
import { BUN } from './bot-access-e2e-fixtures.ts'
import { claim, newTask, noModelCalls, report, taskOf } from './observations-e2e-fixtures.ts'
import { GIT_ID, gitEnv, outcomeWorld } from './outcomes-e2e-fixtures.ts'

/**
 * 决策成效不开模型的端到端总验收（add-decision-outcomes 第 9 节）：9.7 从空仓库交出首个提交能被验收。
 *
 * 用真实的 `bun run demo init`（子进程、沙盒环境）建演示目录，仓库就是它建的 `sandbox-repo`。测试扮演演示角色 `aa`：
 * 领任务、在仓库里做第一个提交、交结果单；本人签收。中枢不核对提交号（design D11，已定由本人确认），
 * 是不是第一个提交由测试自己用 git 核对。退回重交、命令行与网页签收等价见 `packages/hub/test/delivery-e2e.test.ts`。
 */

const DEMO = join(import.meta.dir, 'demo.ts')
const NAME = 'first-commit'
const CONTRACT = `title: 交出首个提交
fields:
  - { name: repo_path, label: 仓库路径, type: text }
  - { name: commit, label: 提交号, type: text }
checks:
  - { checker: required_fields, params: { fields: [repo_path, commit] } }
  - { checker: human_confirm }
`

describe('9.7 从空仓库交出首个提交能被验收', () => {
  test('演示的空仓库还没有任何提交 → 角色领任务、做第一个提交、按约定交仓库路径与提交号 → 本人签收；缺提交号的结果单被拒，角色自己不能签收；git 核对交的就是没有父提交的那一个', async () => {
    // 演示初始化会按真实时间临时起一次中枢，假时钟从真实的此刻起，不倒退。
    const w = await outcomeWorld(Date.now())
    try {
      const paths = raindownPaths(w.home)
      // 沙盒自带的项目文件没有仓库；让演示初始化写它自己的那份。
      rmSync(join(paths.config, 'workspaces', 'demo.yaml'))
      const init = await w.sb.run(
        [BUN, DEMO, 'init'],
        w.sb.env({
          RAINDOWN_DEMO_HOME: w.home,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        }),
      )
      expect(init.code).toBe(0)
      const repo = join(w.home, 'sandbox-repo')
      expect(
        readFileSync(join(paths.config, 'workspaces', 'demo.yaml'), 'utf8').includes(
          JSON.stringify(repo),
        ),
      ).toBe(true)
      specPage({ home: w.home, workspace: 'ws/demo' }, NAME, CONTRACT)
      const env = gitEnv(w)
      const run = async (...args: string[]) => {
        const r = await w.sb.run(['git', '-C', repo, ...args], env)
        return { code: r.code, out: r.stdout.trim() }
      }
      const commit = async (file: string) => {
        writeFileSync(join(repo, file), `${file}\n`)
        expect((await run('add', file)).code).toBe(0)
        expect((await run(...GIT_ID, 'commit', '-q', '-m', `加上 ${file}`)).code).toBe(0)
        return (await run('rev-parse', 'HEAD')).out
      }

      w.now = Date.now()
      await w.start()
      const roles = readFileSync(join(paths.state, 'demo-roles.env'), 'utf8')
      const file = /^CRED_AA='?([^'\n]+)'?$/m.exec(roles)?.[1] ?? ''
      expect(existsSync(file)).toBe(true)
      const aa = readFileSync(file, 'utf8').trim()

      const t = await newTask(w, { goal: '交出首个提交', playbook: NAME, assignee: 'aa' })
      expect(t.status).toBe(201)
      const got = await claim(w, t.id, aa)
      expect(got.status).toBe(200)
      await w.api('POST', '/v1/kb/get', { id: `skills/${NAME}`, task: t.id }, aa)

      // 角色动手之前：这是一个仓库，但还没有 HEAD，也没有任何提交。
      expect((await run('rev-parse', '--is-inside-work-tree')).out).toBe('true')
      expect((await run('rev-parse', '--verify', '-q', 'HEAD')).code).not.toBe(0)
      expect((await run('rev-list', '--all', '--count')).out).toBe('0')
      const first = await commit('README.md')
      expect(first).toMatch(/^[0-9a-f]{40}$/)

      // 缺提交号的结果单被拒，任务还在进行；补齐后收下，等本人确认。
      const deliver = (fields: Record<string, string>) =>
        report(
          w,
          t.id,
          { claim_id: got.claimId, status: 'ready', summary: '做了第一个提交', fields },
          aa,
        )
      for (const missing of ['commit', 'repo_path']) {
        const incomplete = await deliver(
          missing === 'commit' ? { repo_path: repo } : { commit: first },
        )
        expect([incomplete.status, incomplete.code]).toEqual([422, 'submission_rejected'])
        expect(
          incomplete.body?.error?.details?.problems?.map((p: { field: string; code: string }) => [
            p.field,
            p.code,
          ]),
        ).toEqual([[missing, 'missing']])
        expect((await taskOf(w, t.id))?.task?.status).toBe('running')
      }
      const delivered = await deliver({ repo_path: repo, commit: first })
      expect(delivered.status).toBe(200)
      const receipt = delivered.body?.data?.submission
      expect(receipt).toMatchObject({
        task_id: t.id,
        claim_id: got.claimId,
        duplicate: false,
        state: 'pending',
        status: 'verifying',
        checks: [
          { checker: 'required_fields', outcome: 'pass' },
          { checker: 'human_confirm', outcome: 'needs_human' },
        ],
      })
      const submission = receipt.submission_id
      expect(submission).toMatch(/.+/)
      expect((await taskOf(w, t.id))?.task?.status).toBe('verifying')
      const submitted = (await w.events()).filter(
        (e) => e.task_id === t.id && e.type === 'task.submitted',
      )
      expect(submitted.map((e) => [e.seq, e.payload.claim_id, e.payload.submission_id])).toEqual([
        [delivered.body.data.seq, got.claimId, submission],
      ])
      // 结果单按约定的字段顺序记成一项一项。
      const values = submitted.map((e) =>
        (e.payload.fields as { name: string; text: string }[]).map((f) => [f.name, f.text]),
      )
      expect(values).toEqual([
        [
          ['repo_path', repo],
          ['commit', first],
        ],
      ])

      // git 核对：只有一列（没有父提交），且等于结果单里的提交号。
      expect((await run('rev-list', '--parents', '-n', '1', 'HEAD')).out.split(/\s+/)).toEqual([
        String(values[0]?.[1]?.[1]),
      ])

      // 交付方自己不能签收；本人签收后完成，记在本人名下。
      const self = await w.api(
        'POST',
        `/v1/tasks/${t.id}/accept`,
        { submission_id: submission },
        aa,
      )
      expect(self.body?.error?.code).toBe('forbidden')
      expect([self.status, (await taskOf(w, t.id))?.task?.status]).toEqual([403, 'verifying'])
      const accepted = await w.rd(['task', 'accept', t.id, '--submission-id', submission])
      expect(accepted.code).toBe(0)
      expect(accepted.json?.data?.task?.id).toBe(t.id)
      expect(accepted.json?.data?.task?.status).toBe('done')
      expect(accepted.json?.data?.submission?.submission_id).toBe(submission)
      expect(accepted.json?.data?.submission?.state).toBe('accepted')
      expect((await taskOf(w, t.id))?.task?.status).toBe('done')
      const signs = (await w.events()).filter((e) => e.type === 'task.accepted')
      expect(signs.map((e) => [e.task_id, e.actor, e.payload.submission_id])).toEqual([
        [t.id, 'user', submission],
      ])

      // 对照：再做一个提交，同一条 git 命令就有两列——"只有一列"确实能分出是不是第一个。
      const second = await commit('NEXT.md')
      expect((await run('rev-list', '--parents', '-n', '1', 'HEAD')).out.split(/\s+/)).toEqual([
        second,
        first,
      ])
      expect(noModelCalls(w)).toBe(true)
      await w.stop()
    } finally {
      await w.close()
    }
  }, 120_000)
})
