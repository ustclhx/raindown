import { afterAll, beforeAll, describe, test } from 'bun:test'
import { dropBase, type WalkBase, walk, walkBase } from './flow-walk.ts'

/** 云端四个文件各在一处跑，合计二百四十次；本机每个文件跑一小份。 */
const PER_FILE = process.env.CI ? 60 : 8

export function randomWalks(file: number): void {
  describe(`随机的完整运行第 ${file} 份`, () => {
    let base: WalkBase
    beforeAll(async () => {
      base = await walkBase()
    }, 30_000)
    afterAll(() => dropBase(base))
    test(`${PER_FILE} 次：每一步都站得住，最后都走得完`, async () => {
      for (let i = 0; i < PER_FILE; i++) await walk(base, file * 100_000 + i)
    }, 300_000)
  })
}
