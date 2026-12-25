import { describe, test, expect } from 'bun:test'
import { jobIsActive, jobStatusText, jobSummaryLabel, type JobView } from './jobsPanel'

const job = (over: Partial<JobView> = {}): JobView => ({ id: 'j1', command: 'sleep 1', done: false, exitCode: null, status: 'running', ...over })

describe('后台任务面板状态', () => {
  test('jobIsActive：运行中/未结束为真，done 或非 running 状态为假', () => {
    expect(jobIsActive(job())).toBe(true)
    expect(jobIsActive(job({ status: undefined }))).toBe(true)
    expect(jobIsActive(job({ done: true, status: 'exited', exitCode: 0 }))).toBe(false)
    expect(jobIsActive(job({ done: false, status: 'orphaned' }))).toBe(false)
  })

  test('jobStatusText 覆盖 exited/killed/timeout/orphaned/lost/shutdown', () => {
    expect(jobStatusText(job())).toBe('运行中')
    expect(jobStatusText(job({ done: true, status: 'exited', exitCode: 0 }))).toBe('已完成')
    expect(jobStatusText(job({ done: true, status: 'exited', exitCode: 2 }))).toBe('已退出（2）')
    expect(jobStatusText(job({ done: true, status: 'killed', exitCode: -9 }))).toBe('已终止')
    expect(jobStatusText(job({ done: true, status: 'timeout' }))).toBe('已超时')
    expect(jobStatusText(job({ done: true, status: 'orphaned' }))).toBe('宿主重启已清理')
    expect(jobStatusText(job({ done: true, status: 'lost' }))).toBe('进程已不存在')
    expect(jobStatusText(job({ done: true, status: 'shutdown' }))).toBe('宿主关闭时终止')
  })

  test('jobSummaryLabel 统计运行中/异常/总数', () => {
    expect(jobSummaryLabel([job(), job({ id: 'j2', done: true, status: 'exited', exitCode: 0 })])).toBe('1 运行中')
    expect(jobSummaryLabel([job({ done: true, status: 'exited', exitCode: 1 })])).toBe('1 异常')
    expect(jobSummaryLabel([job({ done: true, status: 'exited', exitCode: 0 })])).toBe('1')
  })
})
