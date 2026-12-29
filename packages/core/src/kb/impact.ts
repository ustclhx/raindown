import { z } from 'zod'
import { workspaceRef } from '../schema/common.ts'

/**
 * 改一页做法会影响哪里（add-playbook-flows F3）：只给使用者本人。提差异的角色看不到，回执里也没有。
 *
 * `seen` 是他看到的那一版：哪一页、原来的全文、要改成的全文（或删掉），和按它们算出的影响。写入时按此刻的重算，有一样
 * 不同就不写。
 */

const person = z.strictObject({
  id: z.string(),
  name: z.string().meta({ description: '此刻的显示名，重名的带标识；角色不在了就是标识' }),
})
const lines = z.array(z.string())

export const IMPACT_USES = ['auto', 'entry', 'default'] as const
export const impactSeen = z.string().regex(/^[0-9a-f]{16}$/)

export const playbookImpact = z
  .strictObject({
    seen: impactSeen.meta({ description: '看到的是哪一版：保存、批准时原样带回，变了就不写入' }),
    every: z
      .strictObject({ before: z.string().nullable(), after: z.string().nullable() })
      .meta({ description: '什么时候自己开始，改之前和改之后；没写为 null' }),
    changes: lines.meta({ description: '要交的和检查变了什么，一条一句；没变是空的' }),
    projects: z
      .array(
        z.strictObject({
          workspace: workspaceRef,
          uses: z.array(z.enum(IMPACT_USES)).meta({
            description:
              'auto 打开了自己开始；entry 总入口能用它开工；default 总入口派出的活默认按它做',
          }),
          people: z
            .array(z.strictObject({ post: z.string(), who: z.array(person) }))
            .meta({ description: '改完以后用到的岗位各由谁担任，前面的先做；没人是空的' }),
          problems: lines.meta({ description: '改完以后在这个项目用不了的原因；用得了是空的' }),
        }),
      )
      .meta({ description: '开着这一页的项目' }),
    rules: z
      .array(
        z.strictObject({
          role: person,
          rule: z.string(),
          when: z.string().meta({ description: '什么时候：几点，或哪个数据源来了数据' }),
          condition: z.string().meta({ description: '满足什么' }),
          workspaces: z
            .array(workspaceRef)
            .meta({ description: '会在哪几个项目建任务；说不出来是空的' }),
          problems: lines.meta({ description: '改完以后执行不了的原因；能执行是空的' }),
        }),
      )
      .meta({ description: '选了这一页的自动化规则' }),
  })
  .meta({ description: '只给本人：改这一页做法会影响哪里' })
export type PlaybookImpact = z.infer<typeof playbookImpact>

const USE_TEXT: Readonly<Record<(typeof IMPACT_USES)[number], string>> = {
  auto: '会自己开始',
  entry: '总入口能用它开工',
  default: '总入口派出的活默认按它做',
}

/** 命令行和报错里的写法，一行一句。 */
export function impactLines(i: PlaybookImpact): string[] {
  const none = '不自己开始'
  const { before, after } = i.every
  return [
    ...(before === null && after === null
      ? []
      : [
          before === after
            ? `什么时候开始：${after}，没有变。`
            : `什么时候开始：原来${before ?? none}，改完${after ?? none}。`,
        ]),
    ...i.changes.map((c) => `变了：${c}。`),
    ...i.projects.flatMap((p) => [
      `项目 ${p.workspace}：${p.uses.map((u) => USE_TEXT[u]).join('，')}。`,
      ...p.people.map(
        ({ post, who }) =>
          `  岗位 ${post}：${who.length === 0 ? '还没有人' : who.map((w) => w.name).join('、')}`,
      ),
      ...p.problems.map((x) => `  改完用不了：${x}`),
    ]),
    ...i.rules.flatMap((r) => [
      `角色 ${r.role.name} 的规则 ${r.rule} 选了它：${r.when}，${r.condition}${r.workspaces.length === 0 ? '' : `，在 ${r.workspaces.join('、')} 建任务`}。`,
      ...r.problems.map((x) => `  改完执行不了：${x}`),
    ]),
  ]
}
