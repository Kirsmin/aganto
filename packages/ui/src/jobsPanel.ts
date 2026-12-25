// 后台任务面板纯函数：状态推断与文案（便于 bun test）
export interface JobView {
  id: string
  command: string
  sessionId?: string | null
  status?: string
  done: boolean
  exitCode?: number | null
  startedAt?: number
}

export function jobIsActive(j: JobView): boolean {
  if (j.done) return false
  return !j.status || j.status === 'running'
}

export function jobStatusText(j: JobView): string {
  if (jobIsActive(j)) return '运行中'
  const s = j.status || ''
  switch (s) {
    case 'exited':
      return j.exitCode === 0 ? '已完成' : `已退出（${j.exitCode ?? '?'}）`
    case 'killed': return '已终止'
    case 'timeout': return '已超时'
    case 'orphaned': return '宿主重启已清理'
    case 'lost': return '进程已不存在'
    case 'shutdown': return '宿主关闭时终止'
    default:
      if (j.exitCode != null) return j.exitCode === 0 ? '已完成' : `已退出（${j.exitCode}）`
      return j.done ? '已结束' : '运行中'
  }
}

export function jobSummaryLabel(jobs: JobView[]): string {
  const active = jobs.filter(jobIsActive).length
  const failed = jobs.filter((j) => !jobIsActive(j) && j.exitCode != null && j.exitCode !== 0).length
  if (active) return `${active} 运行中`
  if (failed) return `${failed} 异常`
  return `${jobs.length}`
}
