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
  test('下拉是原生的：选项、停用、默认值、换行和空字符串都原样在，没有脚本也能选能提交', () => {
    const h = html(
      <Select
        name="contract"
        defaultValue={'x\ny'}
        options={[
          { value: 'off', label: '停用的', disabled: true },
          { value: 'x\ny', label: '两行' },
          { value: '', label: '不指定' },
          { label: '代码', options: [{ value: 'pr', label: '合并"请求"' }] },
        ]}
      />,
    )
    expect(h).toMatch(/<select [^>]*name="contract"/)
    expect(h).toMatch(/<option [^>]*disabled=""[^>]*value="off"|value="off"[^>]*disabled=""/)
    expect(h).toMatch(/<option (?=[^>]*value="x\ny")(?=[^>]*selected="")/)
    expect(h).toContain('<optgroup label="代码">')
    expect(h.match(/selected=""/g)).toHaveLength(1)
    // 没写默认值、默认值不存在时都不替浏览器选，由它按自己的规则来。
    for (const node of [
      <Select key="a" name="a" options={options} />,
      <Select key="b" name="b" options={options} defaultValue="none" />,
    ])
      expect(html(node)).not.toContain('selected=""')
    // 只有一个会提交的字段。
    expect(h.match(/ name="/g)).toHaveLength(1)
    expect(h).not.toMatch(/<style|style="/)
  })

  test('占位的字是值为空的第一项：必填时不算选了，也不出现在列表里', () => {
    const node = (required: boolean) =>
      html(<Select name="a" options={options} placeholder="请选择" required={required} />)
    expect(node(true)).toMatch(
      /<select [^>]*required=""[^>]*><option (?=[^>]*hidden="")[^>]*value=""/,
    )
    expect(node(false)).toMatch(/<option [^>]*value=""[^>]*>请选择/)
    expect(node(false)).not.toContain('hidden=""')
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

  test('确认危险操作：不用脚本就有一份能展开、能提交的表单；同页两个互不串', () => {
    const one = (
      <AlertDialog
        trigger="取消任务"
        title="取消这张任务？"
        description="不能恢复。"
        confirm="取消这张任务"
        action="/ui/tasks/t1/cancel"
        fields={{ seq: '3' }}
        note={{ name: '_reason', label: '原因', limit: 200 }}
      />
    )
    const h = html(
      <main>
        {one}
        {one}
      </main>,
    )
    expect(h).toMatch(
      /<details><summary [^>]*>取消任务<\/summary><form [^>]*action="\/ui\/tasks\/t1\/cancel"/,
    )
    expect(h).toContain('<input type="hidden" name="seq" value="3"/>')
    expect(h).toMatch(/type="submit"[^>]*>取消这张任务</)
    expect(h).not.toContain('<noscript')
    const ids = [...h.matchAll(/<textarea [^>]*? id="([^"]+)"/g)].map((m) => m[1])
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(h).toContain(`for="${id}"`)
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
    expect(radio).toContain('aria-describedby="')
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

test('浏览器接管：选中写回原生的，出错退回原生的', () => {
  // 另起一个进程：模拟浏览器要改全局变量，不能影响别的测试。
  const run = Bun.spawnSync([process.execPath, `${import.meta.dir}/takeover.tsx`])
  expect(run.stderr.toString()).toBe('')
  expect(JSON.parse(run.stdout.toString())).toEqual({
    接管: [true, true, true],
    坏数据的没接管: false,
    展开着的没接管: false,
    原生的不进次序: [-1, 'true'],
    初始: '停用的之后第一项',
    名字取自标签: '交付约定',
    选中后: { value: 'x\ny', shown: '两行', events: ['input', 'change'] },
    外面改了选中: '停用的之后第一项',
    外面改了选项: false,
    必填没选: 'true',
    提示后焦点: true,
    弹窗: ['取消这张任务？', '/cancel'],
    后来出错: { enhanced: false, tabIndex: 0, hidden: null },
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
