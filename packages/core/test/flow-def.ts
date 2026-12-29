import {
  type FlowDefinition,
  type FlowStep,
  type FlowWorkStep,
  isOwnerStep,
  type StepGive,
  type StepGraph,
} from '../src/index.ts'
import { type Playbook, parsePlaybook, playbookProblemText } from '../src/kb/playbook.ts'
import { validateKbFile } from '../src/kb/schema.ts'

/** 测试里写一份运行定义的简写：要交的写成"名字: 类型"，名字后面带 ? 是选填，几个值就是可选值。 */

export type Gives = Record<string, 'doc' | 'line' | 'list' | readonly string[]>
export const gives = (short: Gives): StepGive[] =>
  Object.entries(short).map(([key, give]) => {
    const name = key.replace('?', '')
    const base = {
      ...{ name, label: name, help: '' },
      ...(key.endsWith('?') ? {} : { required: true as const }),
    }
    if (give === 'doc') return { ...base, type: 'doc' }
    if (give === 'line') return { ...base, type: 'text', max_length: 200 }
    if (give === 'list') return { ...base, type: 'text', max_length: 1500 }
    return { ...base, type: 'choice', options: [...give] }
  })

/** 一步：不写的照"写一份长文"算，岗位名就用 `by`。 */
export const workStep = (id: string, by: string, over: Partial<FlowWorkStep> = {}): FlowStep => ({
  ...{ id, by, post: by, goal: `做 ${id}`, kind: 'general', gives: gives({ text: 'doc' }) },
  ...over,
})

/** 几步拼成一份定义：最后结果没写时取本人看的那一步，没有就取最后一步。 */
export function flowOf(
  places: FlowDefinition['places'],
  steps: FlowStep[],
  over: Partial<FlowDefinition> = {},
): FlowDefinition {
  const shown = steps.find(isOwnerStep)?.shows.split('.')[0]
  const end = steps.findLast(
    (s) => !isOwnerStep(s) && !steps.some((x) => !isOwnerStep(x) && x.after?.includes(s.id)),
  )
  return {
    ...{ id: 'demo-flow', name: '示例', use_when: '测试', places, steps },
    limits: { hours: 24, parallel: 4 },
    result: shown ?? end?.id ?? 'none',
    ...over,
  }
}

/** 一页做法的全文；`run` 是"怎么跑"里的内容，写成对象时照 JSON 写（也是合法的 YAML）。 */
export const playbookText = (
  name: string,
  run: unknown,
  o: { description?: string; workspace?: string; body?: string } = {},
): string =>
  [
    `---\nname: ${name}\ndescription: ${o.description ?? '测试用的做法'}`,
    ...(o.workspace === undefined ? [] : [`metadata: { workspace: ${o.workspace} }`]),
    `---\n${o.body ?? '照着做。'}\n`,
    `\`\`\`yaml raindown-run\n${typeof run === 'string' ? run : JSON.stringify(run, null, 1)}\n\`\`\`\n`,
  ].join('\n')

export function parsedPage(text: string, name = 'demo-flow'): Playbook | null {
  const file = validateKbFile(`skills/${name}/SKILL.md`, text)
  if (!file.ok || file.data.tier !== 'skill') throw new Error('样例本身要是合法的技能')
  const { body, header } = file.data
  return parsePlaybook({ text, body, header })
}
/** 编出步骤图；写错的直接抛出全部问题。 */
export function graphOf(run: unknown, name = 'demo-flow'): StepGraph {
  const book = parsedPage(playbookText(name, run), name)
  if (book === null || book.graph === null)
    throw new Error((book?.problems ?? []).map(playbookProblemText).join('\n') || '没有编出步骤图')
  return book.graph
}
/** 页里的写法：`gives` 也用简写。 */
export const pageGives = (short: Gives) => gives(short).map(({ help: _help, ...give }) => give)
