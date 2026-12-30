import { expect, test } from 'bun:test'

test('等回话时只换有变化的：打着的字、光标、展开的、填了一半的都不动', () => {
  // 另起一个进程：模拟浏览器要改全局变量，不能影响别的测试。
  const run = Bun.spawnSync([process.execPath, `${import.meta.dir}/live-page.tsx`])
  expect(run.stderr.toString()).toBe('')
  expect(JSON.parse(run.stdout.toString())).toEqual({
    打字: ['打到一半', 1, 3, true],
    没变的不碰: true,
    版本跟到最新: true,
    留着时版本不动: true,
    新的: ['一', '二改', '三'],
    展开的还展开: true,
    填着的不换: ['一', '补一句'],
    留着就接着看: true,
    空出来就换: ['一改', '三'],
    没人等就停: false,
    点了就看: [['三改'], true],
    看不了就停: [['一改'], false],
    处理完就换: ['一改'],
    看不了时照常打开: true,
    填回来的: ['长长的一段', '一'],
    隔多久: [5000],
    带上草稿: [
      [
        { form: 'two', fields: { _text: '第二份\n两行', _to: 'bb' } },
        { form: 'four', fields: { was: 'aa', who: '' } },
        { form: 'lost', fields: { text: '上次的' } },
      ],
      ['one', 'four', 'lost'],
      null,
    ],
    跟着勾选: [
      ['aa', false],
      ['', true],
      ['', false],
    ],
  })
}, 20_000)
