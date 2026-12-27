import { join } from 'node:path'
import type { DoctorOptions } from '../src/doctor.ts'

/** 体检用的测试选项：不读真实的 LaunchAgents，不加载按意思找的小模型。 */
export function doctorOptions(home: string, overrides: DoctorOptions = {}) {
  return {
    launchAgentsDir: join(home, 'LaunchAgents'),
    meaningProblem: async () => null,
    ...overrides,
    env: { PATH: process.env.PATH, ...overrides.env },
  } satisfies DoctorOptions
}
