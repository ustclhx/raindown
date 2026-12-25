import { describe, expect, test } from 'bun:test'
import { compile } from '@tailwindcss/node'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  buildCss,
  buildJs,
  classesWithoutStyle,
  scopeLayers,
  THEME_CSS,
} from '../../../scripts/build-ui.ts'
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
import { MARKS } from '../src/marks.ts'

const html = (node: ReactNode) => renderToStaticMarkup(node)
const options = [
  { value: 'general', label: '通用交付' },
  { label: '代码', options: [{ value: 'pr', label: '合并"请求"' }] },
]

describe('服务端出的内容', () => {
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

  test('能填的在触屏上都不矮于 44 像素，一行的多行输入框也是', () => {
    for (const h of [
      html(<Input name="a" />),
      html(<Textarea name="a" rows={1} />),
      html(<Select name="a" options={options} />),
      html(<Checkbox name="a" label="甲" />),
      html(<RadioGroup name="a" legend="甲" options={[{ value: '1', label: '乙' }]} />),
    ])
      expect(h).toMatch(/touch:(min-)?h-touch/)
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

  test('确认危险操作：同页两个互不串，不带行内样式', () => {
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

describe('按所选项显示', () => {
  test('下拉、单选、勾选的记号都落在选中的那个元素上', () => {
    const h = html(
      <>
        <Select name="a" options={[{ value: 'x', label: '甲', mark: ['push', 'daily'] }]} />
        <RadioGroup name="b" legend="乙" options={[{ value: 'y', label: '乙', mark: 'probe' }]} />
        <Checkbox name="c" label="丙" mark="external" />
      </>,
    )
    expect(h).toMatch(/<option [^>]*data-mark="push daily"/)
    expect(h).toMatch(/<input [^>]*type="radio"[^>]*data-mark="probe"/)
    expect(h).toMatch(/<input [^>]*type="checkbox"[^>]*data-mark="external"/)
    expect(html(<Checkbox name="c" label="丙" />)).not.toContain('data-mark')
  })

  test('每个记号都有两个写法；不认识 :has() 的浏览器里整条不生效，字段照样看得见', async () => {
    const classes = MARKS.flatMap((m) => [`with-${m}:hidden`, `without-${m}:hidden`])
    // 报错时：在 theme.css 末尾给这个记号补上 with-、without- 两段。
    expect(await classesWithoutStyle(classes)).toEqual([])
    const compiler = await compile(await Bun.file(THEME_CSS).text(), {
      base: `${import.meta.dir}/../src/styles`,
      onDependency: () => {},
    })
    const both = 'with-external:without-task-create:hidden'
    const css = compiler.build([...classes, both]).replace(/\s+/g, ' ')
    const guarded = css.slice(css.indexOf('@supports selector(:has(*)) {'))
    const chosen = (m: string) => `:has(:checked[data-mark~="${m}"])`
    for (const m of MARKS) {
      const scope = m === 'lines' ? '[data-file]' : 'form'
      expect(guarded).toContain(`.with-${m}\\:hidden:is(${scope}${chosen(m)} *) { display: none; }`)
      expect(guarded).toContain(
        `.without-${m}\\:hidden:is(${scope}:not(${chosen(m)}) *) { display: none; }`,
      )
    }
    // 叠着写时看的是同一张表单，不要求两张套在一起。
    expect(guarded).toContain(
      `:is(form${chosen('external')} *):is(form:not(${chosen('task-create')}) *) { display: none; }`,
    )
  })
})

test('浏览器接管：选中写回原生的，出错退回原生的', () => {
  // 另起一个进程：模拟浏览器要改全局变量，不能影响别的测试。
  const run = Bun.spawnSync([process.execPath, `${import.meta.dir}/takeover.tsx`])
  expect(run.stderr.toString()).toBe('')
  const { 下拉, 确认, ...rest } = JSON.parse(run.stdout.toString())
  // 接管前、接管后、选了、重置后，提交的内容和有效性都以手写的原生表单为准。
  expect(Object.keys(下拉.raw)).toEqual([
    '首项禁用',
    '没有选项',
    '默认值不存在',
    '带换行',
    '空字符串',
    '必填',
  ])
  expect(下拉.ours).toEqual(下拉.raw)
  // 脚本没加载时和接管后，签收、取消交到同一处、交同样的字段；必填没填都交不出去。
  expect(Object.keys(确认.raw)).toEqual(['签收', '取消'])
  expect(确认.ours).toEqual(确认.raw)
  expect(rest).toEqual({
    接管时有焦点的: true,
    接管到一半出错: [false, 0, null],
    填过又收起的: [
      false,
      [
        ['seq', '4'],
        ['why', '草稿'],
      ],
    ],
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
    跟着变: [
      'a both 都在（甲）',
      '不指定 小一 都在（甲）',
      'b both 都在（乙）',
      '不指定 都在（乙） 小二',
    ],
    选的人进不了新项目: ['b two 小二', 'a  不指定'],
    随选项展开: [false, false, true, true],
    跟着变的重置: 'a both 都在（甲）',
    复制: ['复制命令', '已复制', '第一行 "引号"\n  第二行 <尖括号>'],
    复制不了: ['没能自动复制，文字已经选中，请自己复制', '第一行 "引号"\n  第二行 <尖括号>'],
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
