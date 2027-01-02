import { classifyError, primaryActionForError, type ErrorInfo, type ErrorAction } from '@aganto/schema'

export function turnErrorInfo(turn: { error?: string; errorInfo?: ErrorInfo }): ErrorInfo | null {
  const info = turn.errorInfo ?? (turn.error ? classifyError(turn.error) : null)
  if (!info) return null
  return info
}

export function turnHasProgress(turn: { sawResponse?: boolean; tools?: unknown[]; blocks?: Array<{ kind: string; text?: string }> }): boolean {
  if (turn.sawResponse) return true
  if ((turn.tools?.length ?? 0) > 0) return true
  return (turn.blocks || []).some((b) => (b.kind === 'text' && String(b.text || '').trim().length > 0) || b.kind === 'thinking')
}

export interface ErrorCardPresentation {
  tone: 'warn' | 'danger' | 'info'
  title: string
  message: string
  reason: string
  action: ErrorAction
  secondaryAction: ErrorAction | null
  primaryLabel: string
  secondaryLabel: string
}

export function errorCardPresentation(info: ErrorInfo, opts: { hadProgress: boolean }): ErrorCardPresentation {
  const action = primaryActionForError(info, opts.hadProgress)
  let secondaryAction: ErrorAction | null = null
  if (action === 'settings') secondaryAction = opts.hadProgress ? 'continue' : 'retry'
  else if (action === 'compact' || action === 'none') secondaryAction = 'continue'

  const labels: Record<ErrorAction, string> = {
    continue: '继续', retry: '重试', compact: '压缩并继续', settings: '去设置', none: '',
  }

  let tone: 'warn' | 'danger' | 'info' = 'warn'
  let title = ''
  let message = ''
  switch (info.kind) {
    case 'quota-window':
      tone = 'warn'
      title = '用量额度已达上限'
      message = '5 小时或周期用量窗口已用完，等配额重置后点「继续」即可接着执行。当前进度与上下文均已保留。'
      break
    case 'rate-limit':
      tone = 'warn'
      title = '请求触发限流'
      message = '模型服务暂时限流（请求频率过高），稍后点击「继续」即可恢复，不会重做已完成的步骤。'
      break
    case 'network':
      tone = 'info'
      title = '网络连接异常'
      message = '与模型服务的网络连接失败或中断。网络或代理恢复后点「继续」，将从当前进度接着执行。'
      break
    case 'timeout':
      tone = 'info'
      title = '模型响应超时'
      message = '模型服务长时间未返回数据或请求超时，点击「继续」可基于现有上下文重新发起。'
      break
    case 'server':
      tone = 'info'
      message = '模型服务端返回错误（5xx 或服务繁忙），多为暂时性故障，稍后点「继续」即可恢复。'
      title = '模型服务异常'
      break
    case 'auth':
      tone = 'danger'
      title = '模型鉴权失败'
      message = 'API Key 无效、过期或无权限调用该模型。请到设置检查密钥，或切换其他可用模型后继续。'
      break
    case 'quota-billing':
      tone = 'danger'
      title = '账户余额或额度不足'
      message = '服务商账户额度或余额不足（非周期窗口自动重置），请充值或切换模型服务后继续。'
      break
    case 'context-overflow':
      tone = 'warn'
      title = '上下文超出预算'
      message = '当前对话超出模型上下文窗口预算。可先压缩较早历史再继续（不会删除原始聊天记录）。'
      break
    case 'invalid-request':
      tone = 'danger'
      title = '请求被模型服务拒绝'
      message = opts.hadProgress
        ? '执行中途请求被模型服务明确拒绝，可调整后继续，或切换模型。'
        : '请求刚发出即被模型服务明确拒绝（参数或模型配置问题），修正后点击「重试」。'
      break
    case 'content-filter':
      tone = 'danger'
      title = '内容被安全策略拦截'
      message = '模型服务的内容安全过滤终止了生成，请调整表述或拆分任务后继续。'
      break
    case 'cancelled':
      tone = 'info'
      title = '运行已取消'
      message = '本次运行被取消，可点击「继续」恢复执行。'
      break
    default:
      tone = 'danger'
      title = '任务执行出错'
      message = '执行过程中出现异常。点击「继续」将从当前上下文接着执行，不会重发原任务指令。'
  }

  const reason = info.detail && info.detail.length <= 220 ? info.detail : ''
  return {
    tone, title, message, reason, action, secondaryAction,
    primaryLabel: labels[action],
    secondaryLabel: secondaryAction ? labels[secondaryAction] : '',
  }
}
