import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, raindownPaths, suggestionDigest } from '@raindown/core'
import { internalHeaderOf, writeText } from '../../core/test/helpers.ts'
import type { EventInput } from '../src/ledger/store.ts'
import type { FlowHub } from './flow-hub-fixtures.ts'
import { commitAll } from './playbook-fixtures.ts'

/** 运行里的任务提议改知识（add-playbook-flows F11）：直接写进账本，批准的另写进知识库。 */

type Hub = Pick<FlowHub, 'home' | 'store'>
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const append = (h: Hub, events: EventInput[], actor: string) => {
  const r = h.store.appendMany(events, { actor })
  if (!r.ok) throw new Error(`${r.error.code} ${r.error.message}`)
}

let made = 0
export function suggestEdit(
  h: Hub,
  o: { task: string; role: string; path: string; after: string; replaces?: string },
): string {
  const id = `sg-${(++made).toString(16).padStart(12, '0')}`
  const file = join(raindownPaths(h.home).brain, `${o.path}.md`)
  const tier = o.path.startsWith('norms/') ? 'norm' : 'internal'
  const content = {
    workspace: 'ws/global',
    by: o.role,
    why: '这一次用下来，原来的写法漏了一条。',
    touches: [tier === 'norm' ? 'spec' : 'other'],
    target: o.path,
    from_task: o.task,
    ...(o.replaces === undefined ? {} : { replaces: o.replaces }),
    kind: 'kb_diff',
    kb_diff: {
      tier,
      path: o.path,
      base: existsSync(file) ? sha(readFileSync(file, 'utf8')) : null,
      after: o.after,
      after_digest: sha(o.after),
    },
  }
  const payload = {
    ...content,
    id,
    digest: suggestionDigest(content as unknown as Parameters<typeof suggestionDigest>[0]),
  }
  const event = (type: string, data: object) =>
    ({ type, workspace: 'ws/global', payload: data }) as unknown as EventInput
  append(
    h,
    [
      event('suggestion.created', payload),
      ...(o.replaces === undefined
        ? []
        : [event('suggestion.superseded', { id: o.replaces, by: id })]),
    ],
    `role:${o.role}`,
  )
  return id
}

/** 本人批准。 */
export async function approveEdit(h: Hub, id: string): Promise<void> {
  const payload = h.store.getSuggestion(id)?.payload
  if (payload?.kind !== 'kb_diff') throw new Error(`没有 ${id} 这条知识修改`)
  const { brain } = raindownPaths(h.home)
  const { path, after, after_digest } = payload.kb_diff
  writeText(join(brain, `${path}.md`), after)
  await commitAll(h.home)
  const commit = (await git(brain, ['rev-parse', 'HEAD'])).stdout.trim()
  append(
    h,
    [
      {
        type: 'suggestion.approved',
        workspace: 'ws/global',
        payload: {
          id,
          fingerprint: sha(id),
          effect: { kind: 'kb_diff', path, commit, after_digest },
        },
      } as EventInput,
    ],
    'user',
  )
}
export const rejectEdit = (h: Hub, id: string): void =>
  append(
    h,
    [{ type: 'suggestion.rejected', workspace: 'ws/global', payload: { id } } as EventInput],
    'user',
  )

/** 一条内部知识的全文。 */
export const noteOf = (title: string, body: string): string =>
  `---\n${JSON.stringify(internalHeaderOf('note', { title }))}\n---\n${body}`
