import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import type { FlowTemplate, FlowTemplates } from './types.ts'

/**
 * 随代码带的两个模板（add-flows D13）。位置上的人是空的，所以过不了 `parseFlow`；填好人能过，由测试核。
 * 名字、什么时候用在文件里只写一遍，定义里的从那里来。
 */
const FILES = ['three-drafts', 'make-and-check'] as const

type TemplateFile = Omit<FlowTemplate, 'definition'> & {
  definition: Pick<FlowTemplate['definition'], 'places' | 'limits' | 'steps'>
}

let loaded: FlowTemplate[] | null = null

export const flowTemplates: FlowTemplates = () => {
  loaded ??= FILES.map((file) => {
    const text = readFileSync(new URL(`./templates/${file}.yaml`, import.meta.url), 'utf8')
    const { definition, ...rest } = parse(text) as TemplateFile
    const { id, name, use_when } = rest
    return { ...rest, definition: { id, name, use_when, ...definition } }
  })
  return structuredClone(loaded)
}
