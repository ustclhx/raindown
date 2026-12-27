import {
  type DoctorOptions,
  formatDoctorReport,
  HubClient,
  raindownHomeSource,
  resolveRaindownHome,
  runDoctor,
} from '@raindown/core'
import { defineCommand } from '../command.ts'

export const createDoctorCommand = (options: DoctorOptions = {}) =>
  defineCommand({
    name: 'doctor',
    summary: '检查 raindown-home、git 仓库、密钥扫描钩子与外部工具',
    run: ({ actor }) => {
      const home = resolveRaindownHome(process.env)
      // 中枢状态最多读一次：叫醒密钥与角色固定值冲突共用同一份结果。
      let read: ReturnType<HubClient['status']> | undefined
      const status = () => {
        read ??= new HubClient({ home, actor }).status()
        return read
      }
      return runDoctor(home, raindownHomeSource(process.env), {
        // 叫醒引用的密钥（add-bot-access D17）只在本人的中枢状态里；中枢没运行时报"未知"。
        hubStatus: status,
        // 角色文件与第一次签发时固定的值不一致（add-observations-and-triage D11）：同一次状态读取。
        roleConflicts: status,
        ...options,
      })
    },
    human: formatDoctorReport,
  })

export const doctorCommand = createDoctorCommand()
