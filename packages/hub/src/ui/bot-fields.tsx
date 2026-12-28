import {
  type Capability,
  PRINCIPAL_CAPABILITIES,
  PRINCIPAL_KINDS,
  PRINCIPAL_WORKSPACES_MAX,
  type PrincipalKind,
  type Result,
} from '@raindown/core'
import { Alert, Disclosure, Field, Input, RadioGroup } from '@raindown/ui'
import type { FC } from 'react'
import { type FormValues, formValue } from './forms.ts'
import { GLOBAL_REF, type ProjectNames } from './project-names.ts'
import {
  CapabilityChoices,
  type FieldProblems,
  ProjectChoices,
  ReadsExternalChoice,
} from './role-views.tsx'

/** 新接一个 bot 要填的几项：名字、项目、更多设置。批准页和填请求头接入共用。 */
export interface BotValues {
  name: string
  workspaces: string[]
  can: Capability[]
  principal_kind: PrincipalKind
  reads_external: boolean
}

/** 每个项目、每种能力单占一项，再加名字、种类和各页自己的几项。 */
export const BOT_PARTS_MAX = PRINCIPAL_WORKSPACES_MAX + PRINCIPAL_CAPABILITIES.length + 5
const FIELDS = new Set(['name', 'workspaces', 'can', 'principal_kind', 'reads_external'])

export const emptyBot = (projects: ProjectNames): BotValues => {
  const own = projects.refs.filter((ref) => ref !== GLOBAL_REF)
  return {
    name: '',
    // 只有一个项目时没得选，先勾上；有几个就由使用者自己定。
    workspaces: own.length === 1 ? own : [],
    can: [],
    principal_kind: 'automated',
    reads_external: false,
  }
}

const oneOf = <T extends string>(all: readonly T[], x: string): x is T =>
  (all as readonly string[]).includes(x)

/** 从表单读出来；有不认识的项、页面上选不出来的值时为 null。`extra` 是这一页另有的项。 */
export function readBot(form: FormValues, extra: readonly string[]): BotValues | null {
  const kind = formValue(form, 'principal_kind') ?? 'automated'
  const can = form.get('can') ?? []
  if ([...form.keys()].some((k) => !FIELDS.has(k) && !extra.includes(k))) return null
  if (!oneOf(PRINCIPAL_KINDS, kind)) return null
  if (!can.every((x) => oneOf(PRINCIPAL_CAPABILITIES, x))) return null
  return {
    name: (formValue(form, 'name') ?? '').trim(),
    workspaces: form.get('workspaces') ?? [],
    can: can as Capability[],
    principal_kind: kind,
    reads_external: formValue(form, 'reads_external') === 'yes',
  }
}

const KEYS = new Set(['name', 'workspaces', 'can', 'kind', 'reads_external'])

/** 建不成角色的逐项问题，按表单项归位；认不出是哪一项的放在最上面。 */
export function botProblems(
  error: Extract<Result<unknown>, { ok: false }>['error'],
  hide: (text: string) => string,
): FieldProblems {
  const map: FieldProblems = new Map()
  const problems = (error.details as { problems?: unknown } | undefined)?.problems
  if (!Array.isArray(problems)) return map
  for (const p of problems as { path?: unknown; message?: unknown }[]) {
    if (typeof p?.message !== 'string') continue
    const head = typeof p.path === 'string' ? (p.path.split(/[.[]/)[0] ?? '') : ''
    const key = KEYS.has(head) ? head : ''
    map.set(key, [...(map.get(key) ?? []), hide(p.message)])
  }
  return map
}

const problemOf = (problems: FieldProblems, field: string) => problems.get(field)?.join('；')

/** 认不出是哪一项的问题，放在页面最上面。 */
export const GeneralProblem: FC<{ problems: FieldProblems }> = ({ problems }) => {
  const general = problemOf(problems, '')
  return general ? <Alert variant="danger" title={general} /> : null
}

const KIND_CHOICE: Record<PrincipalKind, string> = {
  automated: '算它自己交的，等你签收',
  human: '算你交的，它只是帮你做',
}

export const BotFields: FC<{
  values: BotValues
  projects: ProjectNames
  problems: FieldProblems
}> = ({ values, projects, problems }) => {
  const problem = (field: string) => problemOf(problems, field)
  const moreOpen =
    problems.has('can') ||
    values.can.length > 0 ||
    problems.has('reads_external') ||
    problems.has('kind') ||
    values.reads_external ||
    values.principal_kind !== 'automated'
  return (
    <>
      <div data-field="name">
        <Field
          id="c-name"
          label="在 Raindown 里叫什么"
          help="最多 40 个字，例如 设计师。"
          error={problem('name')}
          required
        >
          <Input name="name" defaultValue={values.name} maxLength={40} autoComplete="off" />
        </Field>
      </div>
      <ProjectChoices
        values={values.workspaces}
        projects={projects}
        problem={problem('workspaces')}
      />
      <Disclosure summary="更多设置" open={moreOpen}>
        <div className="flex flex-col gap-6">
          <CapabilityChoices
            can={values.can}
            problem={problem('can')}
            creating
            readsExternal={values.reads_external}
          />
          <RadioGroup
            name="principal_kind"
            legend="它交的结果算谁的"
            defaultValue={values.principal_kind}
            error={problem('kind')}
            options={(['automated', 'human'] as const).map((k) => ({
              value: k,
              label: KIND_CHOICE[k],
              id: `c-kind-${k}`,
            }))}
          />
          <ReadsExternalChoice
            checked={values.reads_external}
            problem={problem('reads_external')}
          />
        </div>
      </Disclosure>
    </>
  )
}
