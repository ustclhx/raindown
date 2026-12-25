/** @jsxImportSource react */
import { describe, expect, test } from 'bun:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildCss, buildJs, scopeLayers } from '../../../scripts/build-ui.ts'
import {
  Alert,
  AlertDialog,
  AlertIcon,
  Button,
  ButtonLink,
  Checkbox,
  Field,
  Input,
  RadioGroup,
  Segmented,
  Select,
  Table,
  TableBody,
  TableCell,
  TableRow,
  Textarea,
} from '../src/index.ts'

const html = (node: ReactNode) => renderToStaticMarkup(node)
const options = [
  { value: 'general', label: '通用交付' },
  { label: '代码', options: [{ value: 'pr', label: '合并"请求"' }] },
]

describe('服务端出的内容', () => {
  test('下拉：字段名和值与原生下拉一样，没写默认值就是第一项；没有行内样式', () => {
    const value = (h: string) => /<input[^>]*name="contract"[^>]*>/.exec(h)?.[0]
    const first = html(<Select name="contract" options={options} aria-label="交付约定" />)
    expect(value(first)).toContain('value="general"')
    expect(value(html(<Select name="contract" options={options} defaultValue="pr" />))).toContain(
      'value="pr"',
    )
    const empty = html(<Select name="contract" options={options} placeholder="请选择" required />)
    expect(value(empty)).toContain('value=""')
    expect(value(empty)).toContain('required')
    expect(empty).toContain('请选择')
    expect(first + empty).not.toMatch(/<style|style="/)
  })

  test('接管用的数据能原样读回来；同一页的几个部件编号不同', () => {
    const page = html(
      <form>
        <Select name="a" options={options} />
        <Select name="b" options={options} />
      </form>,
    )
    const attr = (name: string) =>
      [...page.matchAll(new RegExp(`${name}="([^"]*)"`, 'g'))].map((m) => m[1] as string)
    expect(new Set(attr('data-island-id')).size).toBe(2)
    const props = JSON.parse((attr('data-props')[0] as string).replaceAll('&quot;', '"'))
    expect(props).toMatchObject({ name: 'a', options })
    const ids = attr(' id')
    expect(new Set(ids).size).toBe(ids.length)
  })

  test('一项表单：标签、说明、错误、字数上限都连到控件上，下拉也一样', () => {
    const field = (control: ReactNode) =>
      html(
        <Field id="goal" label="目标" help="写清要什么。" error="不能为空" limit={400} required>
          {control}
        </Field>,
      )
    for (const h of [
      field(<Textarea name="goal" />),
      field(<Input name="goal" />),
      field(<Select name="goal" options={options} />),
    ]) {
      expect(h).toContain('for="goal"')
      expect(h).toMatch(/ id="goal"/)
      expect(h).toContain('aria-describedby="goal-error goal-help"')
      expect(h).toContain('aria-invalid="true"')
      expect(h).toContain('写清要什么。 最多 400 个字')
    }
    expect(field(<Textarea name="goal" />)).toContain('maxLength="400"')
  })

  test('按钮默认提交表单；纯图标的有名字；链接样子的按钮是链接', () => {
    expect(html(<Button>保存</Button>)).toContain('type="submit"')
    const icon = html(
      <Button iconLabel="关闭" type="button">
        <AlertIcon />
      </Button>,
    )
    expect(icon).toContain('aria-label="关闭"')
    expect(icon).toContain('type="button"')
    expect(html(<ButtonLink href="/ui/tasks/new">新建任务</ButtonLink>)).toMatch(
      /^<a [^>]*href="\/ui\/tasks\/new"/,
    )
  })

  test('确认危险操作：没有脚本时有一份能直接提交的表单', () => {
    const h = html(
      <AlertDialog
        trigger="取消任务"
        title="取消这张任务？"
        description="不能恢复。"
        confirm="取消这张任务"
        action="/ui/tasks/t1/cancel"
        fields={{ seq: '3' }}
        note={{ name: '_reason', label: '原因', limit: 200 }}
      />,
    )
    const fallback = /<noscript>(.*)<\/noscript>/s.exec(h)?.[1] ?? ''
    expect(fallback).toContain('action="/ui/tasks/t1/cancel"')
    expect(fallback).toContain('<input type="hidden" name="seq" value="3"/>')
    expect(fallback).toContain('name="_reason"')
    expect(fallback).toMatch(/type="submit"[^>]*>取消这张任务</)
    expect(h).not.toMatch(/<style|style="/)
  })

  test('原生的几种：勾选、单选、分段切换、表格、提示', () => {
    expect(html(<Checkbox name="own" label="我要亲自看" defaultChecked />)).toMatch(
      /type="checkbox"[^>]*checked/,
    )
    const radio = html(
      <RadioGroup
        name="kind"
        legend="数据怎么来"
        options={[
          { value: 'pull', label: '去取' },
          { value: 'push', label: '等推送' },
        ]}
        defaultValue="push"
        error="选一个"
      />,
    )
    expect(radio).toMatch(/checked=""[^>]*value="push"|value="push"[^>]*checked=""/)
    expect(radio).toContain('aria-describedby="kind-error"')
    expect(
      html(<Segmented label="排列" items={[{ href: '?a', label: '四列', current: true }]} />),
    ).toContain('aria-current="page"')
    expect(
      html(
        <Table label="用量">
          <TableBody>
            <TableRow>
              <TableCell numeric>3</TableCell>
            </TableRow>
          </TableBody>
        </Table>,
      ),
    ).toMatch(/<section aria-label="用量" tabindex="0"/i)
    expect(html(<Alert variant="danger" title="没有保存成" />)).toContain('role="alert"')
  })
})

describe('构建结果', () => {
  test('新样式只在标了 data-ui 的范围里生效，旧样式在最低一层且原样保留', async () => {
    const css = await buildCss()
    expect(css.startsWith('@layer legacy, theme, base, components, utilities;')).toBe(true)
    expect(css).toContain('--color-background:#fff')
    for (const layer of ['base', 'utilities'])
      expect(css).toMatch(new RegExp(`@layer ${layer}\\{@scope ?\\(\\[data-ui\\]\\) to`))
    const legacy = await Bun.file('packages/hub/src/ui/static/app.css').text()
    expect(css.endsWith(`@layer legacy {\n${legacy}}\n`)).toBe(true)
  })

  test('包范围时认得引号和转义里的花括号', () => {
    expect(scopeLayers('@layer base{a{content:"}"}.b\\}{c:d}}x{y:z}')).toBe(
      '@layer base{@scope ([data-ui]) to ([data-legacy]){a{content:"}"}.b\\}{c:d}}}x{y:z}',
    )
  })

  test('脚本里没有服务端渲染的代码，也不需要 eval', async () => {
    const js = await buildJs()
    expect(js).not.toContain('renderToString')
    expect(js).not.toMatch(/\beval\(|new Function\(/)
  })
})
