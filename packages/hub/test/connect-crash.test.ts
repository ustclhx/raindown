import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
import { connectRig, type Rig } from './connect-rig.ts'
import { cleanRoots } from './roles-fixtures.ts'

/**
 * 换令牌的四步之间强行停掉中枢再启动（add-bot-connect D7"先写令牌表，后写登记表，登记表那一次写入才算数"）：
 * 有效凭据数、列表和实际能不能调用三者始终一致。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  cleanRoots(roots)
})

async function killedAt(rig: Rig, code: string, point: string): Promise<Rig> {
  await rig.close()
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'connect-crash.ts')], {
    env: {
      ...process.env,
      HOME_DIR: rig.home,
      CODE: code,
      NOW: String(rig.now()),
      POINT: point,
    },
    stdout: 'ignore',
    stderr: 'pipe',
  })
  const stderr = await new Response(child.stderr).text()
  await child.exited
  if (child.signalCode !== 'SIGKILL') throw new Error(`没有停在 ${point}：${stderr}`)
  return connectRig(roots, cleanups, { home: rig.home, now: rig.now() })
}
const active = (rig: Rig, role: string) =>
  rig.tokens.roleCredentials(role).filter((c) => c.revoked_at === null)

for (const point of ['login-table', 'trial', 'registry']) {
  const swapped = point === 'registry'
  test(`重新登录停在 ${point} 之后：${swapped ? '新的有效、旧的已撤销' : '旧的照用、新的用不了'}`, async () => {
    const before = await connectRig(roots, cleanups)
    const old = await before.signIn()
    const rig = await killedAt(before, old.code, point)
    // 令牌表里确实留下了两份，靠登记表判断算哪一份；收拾之前就已经对得上，不靠启动时的清理。
    expect(rig.logins.data.logins.length).toBe(2)
    const check = async () => {
      expect(await rig.call(old.access, old.code)).toBe(swapped ? 401 : 200)
      const [listed, ...more] = rig.service.logins(old.role)
      expect([more, listed?.ended]).toEqual([[], null])
      expect(active(rig, old.role).map((c) => c.id)).toEqual([listed?.credential_id as string])
      expect(listed?.credential_id === old.credential).toBe(!swapped)
    }
    await check()
    await rig.backend.sweep()
    expect(rig.logins.data.logins.length).toBe(1)
    await check()
    if (swapped) expect((await rig.refresh(old.asked, old.refresh)).status).toBe(400)
    else expect((await rig.refresh(old.asked, old.refresh)).status).toBe(200)
    // 再登录一次就好。
    const again = await rig.signIn(old.code)
    expect(await rig.call(again.access, old.code)).toBe(200)
    expect(active(rig, old.role).map((c) => c.id)).toEqual([again.credential])
  })
}

test('第一次登录停在登记表写成之前：没有能用的新凭据，列表里也没有多出一条', async () => {
  const before = await connectRig(roots, cleanups)
  const code = await before.address()
  const rig = await killedAt(before, code, 'trial')
  const role = rig.service.address(code)?.role as string
  expect(rig.logins.data.logins.length).toBe(1)
  expect([active(rig, role), rig.service.logins(role)]).toEqual([[], []])
  await rig.backend.sweep()
  expect(rig.logins.data.logins).toEqual([])
  const again = await rig.signIn(code)
  expect(await rig.call(again.access, code)).toBe(200)
})
