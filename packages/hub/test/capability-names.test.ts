import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  PRINCIPAL_CAPABILITIES,
  PRINCIPAL_CAPABILITIES_DESCRIPTION,
  PRINCIPAL_CAPABILITY_TEXT,
} from '@raindown/core'
import { Glob } from 'bun'
import { createElement } from 'react'
import { ProjectNames } from '../src/ui/project-names.ts'
import { fragment } from '../src/ui/render.ts'
import { WizardPage } from '../src/ui/role-views.tsx'
import { inShell } from './bare-page.ts'
import { visibleText } from './web-wording.ts'

/**
 * 角色能力的叫法只有一处（`core/src/principals/types.ts` 的 `PRINCIPAL_CAPABILITY_TEXT`）：网页角色页、
 * 数据源表单的提示、接口与命令行的说明、收数据口与核心的报错都从这里取。这里守着两件事：
 * 能力名的字面只出现在那一处；旧叫法"记录数据"在代码、文档、接口模式里一处也不许有。
 */

const ROOT = join(import.meta.dir, '..', '..', '..')
const files = (pattern: string) => [...new Glob(pattern).scanSync({ cwd: ROOT })]

describe('能力名只有一处', () => {
  test('角色表单每一项必须显示核心给这项能力的名字', () => {
    const html = fragment(
      inShell(
        createElement(WizardPage, {
          model: {
            values: {
              id: '',
              name: '',
              kind: 'automated',
              workspaces: [],
              can: [],
              claim_minutes: '',
              reads_external: false,
              max_active: '',
            },
            projects: new ProjectNames(),
            error: null,
            problems: new Map(),
          },
        }),
      ),
    )
    for (const cap of PRINCIPAL_CAPABILITIES) {
      const label =
        new RegExp(`<label[^>]*><input[^>]* id="r-can-${cap}"[^>]*>([\\s\\S]*?)</label>`).exec(
          html,
        )?.[1] ?? ''
      expect(visibleText(label).trim().split('（')[0]).toBe(PRINCIPAL_CAPABILITY_TEXT[cap])
    }
  })

  test('角色文件、接口、命令行的说明由同一张表拼出，每种能力都在', () => {
    for (const c of PRINCIPAL_CAPABILITIES) {
      expect(PRINCIPAL_CAPABILITIES_DESCRIPTION).toContain(
        `${c}（${PRINCIPAL_CAPABILITY_TEXT[c]}）`,
      )
    }
    for (const schema of [
      'schemas/config/principal.schema.json',
      'schemas/protocol/roles-add.request.schema.json',
      'schemas/protocol/roles-edit.request.schema.json',
    ]) {
      const text = readFileSync(join(ROOT, schema), 'utf8')
      // 生成的模式里写的就是这张表拼出的说明（改了表要跑 bun run schemas:gen）。
      expect(text.includes(JSON.stringify(PRINCIPAL_CAPABILITIES_DESCRIPTION))).toBe(true)
    }
  })

  test('能力名的字面只写在核心那张表里：别处要用就从 @raindown/core 取 PRINCIPAL_CAPABILITY_TEXT', () => {
    const owner = 'packages/core/src/principals/types.ts'
    const names = [PRINCIPAL_CAPABILITY_TEXT.data_put, PRINCIPAL_CAPABILITY_TEXT.data_query]
    // "建任务"也是普通说法（"不会建任务"），所以只拦句子里当能力名引用的写法：要写成 quotedCapability('task_create')。
    const quoted = Object.values(PRINCIPAL_CAPABILITY_TEXT).flatMap((n) => [`“${n}”`, `"${n}"`])
    const offenders = files('packages/*/src/**/*.{ts,tsx}')
      .filter((f) => f !== owner)
      .filter((f) => {
        const text = readFileSync(join(ROOT, f), 'utf8')
          .split('\n')
          .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
          .join('\n')
        const checked = [...quoted, ...names]
        return checked.some((n) => text.includes(n))
      })
    expect(offenders).toEqual([])
  })

  test('旧叫法"记录数据"不再出现：一律写"往数据源写数据"（取自 PRINCIPAL_CAPABILITY_TEXT.data_put）', () => {
    const offenders = [
      ...files('packages/*/src/**/*.{ts,tsx}'),
      ...files('docs/**/*.md'),
      ...files('schemas/**/*.json'),
    ].filter((f) => readFileSync(join(ROOT, f), 'utf8').includes('记录数据'))
    expect(offenders).toEqual([])
  })
})
