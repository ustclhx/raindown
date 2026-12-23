import { describe, expect, test } from 'bun:test'
import { ProjectNames } from '../src/ui/project-names.ts'

const names = new ProjectNames(
  [
    { ref: 'ws/global', name: 'Global' },
    { ref: 'ws/shop', name: '示例商店' },
    { ref: 'ws/tea-a', name: '茶馆' },
    { ref: 'ws/tea-b', name: ' 茶馆\n' },
    { ref: 'ws/blank', name: '  ' },
    { ref: 'ws/fake', name: '全局' },
    { ref: 'ws/leak', name: '密语 abc' },
  ],
  (text) => text.replaceAll('abc', '[已遮]'),
)

describe('网页上的项目叫法', () => {
  test('用名称；自带的叫"全局"；重复的带标识；空白名称、已删的退回标识；疑似密钥遮住', () => {
    expect(names.of('ws/shop')).toBe('示例商店')
    expect(names.of('ws/tea-a')).toBe('茶馆（tea-a）')
    expect(names.of('ws/tea-b')).toBe('茶馆（tea-b）')
    // 旁边已写标识的地方只要名称。
    expect([names.plain('ws/tea-a'), names.plain('ws/tea-b')]).toEqual(['茶馆', '茶馆'])
    expect([names.plain('ws/blank'), names.plain('ws/gone')]).toEqual(['blank', 'gone'])
    expect(names.of('ws/blank')).toBe('blank')
    expect(names.of('ws/gone')).toBe('gone')
    expect(names.of('ws/leak')).toBe('密语 [已遮]')
    // 自己起名叫"全局"时，两个都带标识。
    expect([names.of('ws/global'), names.of('ws/fake')]).toEqual(['全局（global）', '全局（fake）'])
    expect(new ProjectNames().of('ws/global')).toBe('全局')
  })

  test('几个连写；系统说明里的标识换成名称', () => {
    expect(names.list(['ws/shop', 'ws/gone'])).toBe('示例商店、gone')
    expect(names.inText('每天 09:00（在项目 ws/shop）；项目 ws/gone 不存在')).toBe(
      '每天 09:00（在项目 示例商店）；项目 gone 不存在',
    )
  })
})

test('清洗后仍能区分其他项目、已删的标识、重名后缀和筛选文字', () => {
  const labels = new ProjectNames(
    [
      { ref: 'ws/store', name: '\u202E茶\u0001馆' },
      { ref: 'ws/tea', name: '茶馆' },
      { ref: 'ws/copy', name: '茶馆（tea）' },
      { ref: 'ws/blank', name: '  ' },
      { ref: 'ws/mimic', name: 'blank' },
      { ref: 'ws/live', name: 'gone' },
      { ref: 'ws/all', name: '所有项目' },
      { ref: 'ws/key', name: '密语\t\t内容' },
    ],
    (text) => text.replaceAll('密语 内容', '[已遮]'),
  )
  expect(labels.of('ws/store')).toBe('茶馆（store）')
  expect(labels.of('ws/copy')).not.toBe(labels.of('ws/tea'))
  expect(labels.of('ws/blank')).not.toBe(labels.of('ws/mimic'))
  expect(labels.of('ws/live')).not.toBe(labels.of('ws/gone'))
  expect(labels.of('ws/all')).not.toBe('所有项目')
  expect(labels.of('ws/key')).toBe('[已遮]')
})
