// RunLoop：主循环（无步数上限）+ 环境上下文 + 注入排空。从 host.ts 拆出，行为不变。
import * as path from 'node:path'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { newId, type NewEvent, type UserAttachment, type WorkProfile } from '@aganto/schema'
import { renderContext } from '@aganto/core'
import { buildRequestBody, inlineBlobImages, streamChat } from './llm.js'
import { enrichAttachment } from './attachments.js'
import type { Host, ActiveRun, Injection, Runtime } from './host.js'

export class RunLoop {
  constructor(private host: Host) {}

  drainInjections(sessionId: string, runId: string) {
    const host = this.host
    const rt = host.runtime(sessionId)
    const events: NewEvent[] = []
    // 持久化队列中的 insert 项
    const inserts = host.store.queueList(rt.header.projectId).filter((q) => q.sessionId === sessionId && q.mode === 'insert')
    for (const q of inserts) {
      events.push({
        t: 'user.msg', projectId: rt.header.projectId, sessionId, runId,
        payload: { text: q.text, source: 'user', ...(q.attachments?.length ? { attachments: q.attachments } : {}) },
      })
      host.store.queueRemove(q.id)
    }
    if (inserts.length) host.broadcastQueue(rt.header.projectId)
    // 内存注入（agent-message / subagent-settled，崩溃由 inbox/结算恢复）
    while (rt.injections.length) {
      const inj = rt.injections.shift()!
      events.push({
        t: 'user.msg', projectId: rt.header.projectId, sessionId, runId,
        causationId: inj.causationId,
        payload: { text: inj.text, source: inj.source, from: inj.from },
      })
    }
    if (events.length) host.commit(events)
  }

  // ---------- 环境上下文（run 开始时计算一次，保 cache 前缀稳定） ----------
  private buildEnvContext(rt: Runtime, injectAgentsMd = true): string {
    const lines = [
      `工作目录: ${rt.header.cwd}`,
      `平台: ${process.platform} (${os.arch()})`,
      `日期: ${new Date().toISOString().slice(0, 10)}`,
    ]
    try {
      const branch = Bun.spawnSync(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rt.header.cwd }).stdout.toString().trim()
      if (branch) lines.push(`git 分支: ${branch}`)
    } catch { /* 非 git 仓库 */ }
    // 项目约定：AGENTS.md（工作目录 + 项目根，去重；由工作模式 injectAgentsMd 控制）
    if (injectAgentsMd) {
      const roots = [...new Set([rt.header.cwd, this.host.store.getProject(rt.header.projectId)?.path ?? rt.header.cwd])]
      for (const dir of roots) {
        const p = path.join(dir, 'AGENTS.md')
        try {
          const text = fs.readFileSync(p, 'utf8').slice(0, 16_000)
          if (text.trim()) lines.push(`\n项目约定（${p}，必须遵守）：\n${text}`)
        } catch { /* 无 AGENTS.md */ }
      }
    }
    return `\n\n[环境]\n${lines.join('\n')}`
  }

  systemPromptFor(sessionId: string, profile: WorkProfile): string {
    const rt = this.host.runtime(sessionId)
    let prompt = profile.systemPrompt + rt.lastEnv
    if (rt.fixedPermission) {
      prompt += `\n\n你的权限档位固定为 ${rt.fixedPermission}，创建时设定，不可从内部更改。`
    }
    return prompt
  }

  /** 附件校验 + 文档文本补齐（图片/文档 blob 必须存在） */
  prepareAttachments(attachments?: UserAttachment[]): UserAttachment[] | undefined {
    if (!attachments?.length) return undefined
    return attachments.map((a) => {
      if (!/^[0-9a-f]{64}$/.test(a.blobRef) || !this.host.store.blobExists(a.blobRef)) throw new Error('附件不存在或已失效')
      return enrichAttachment(a, (ref) => this.host.store.blobGetBytes(ref))
    })
  }

  // ---------- 主循环 ----------
  startRun(sessionId: string, text: string, opts: { source?: Injection['source']; causationId?: string; from?: string; providerIdOverride?: string; attachments?: UserAttachment[] } = {}): string {
    const host = this.host
    const rt = host.runtime(sessionId)
    if (rt.header.retiredAt || host.store.getSession(sessionId)?.retiredAt) throw new Error('会话已归档，请先恢复会话')
    if (rt.activeRun) throw new Error('session busy')
    const attachments = this.prepareAttachments(opts.attachments)
    const runId = newId('run')
    const profile = host.profileFor(sessionId)
    const provider = host.config.provider(opts.providerIdOverride ?? profile.providerId)
    let resolveDone = () => {}
    const done = new Promise<void>((r) => { resolveDone = r })
    const active: ActiveRun = { runId, abort: new AbortController(), soft: false, status: 'running', providerId: provider?.id, done, resolveDone }
    rt.activeRun = active
    rt.pinnedTools = host.buildToolList(sessionId)
    rt.lastEnv = this.buildEnvContext(rt, profile.injectAgentsMd !== false)

    const base = { projectId: rt.header.projectId, sessionId, runId }
    const source = opts.source ?? 'user'
    host.commit([
      {
        t: 'user.msg', ...base, causationId: opts.causationId,
        payload: { text, source, from: opts.from, ...(attachments?.length ? { attachments } : {}) },
      },
      { t: 'run.started', ...base, payload: { profileId: profile.id, model: provider?.model ?? '(未配置)', providerId: provider?.id ?? '' } },
    ])
    // 第一次发送成功：为尚无标题的根会话自动生成标题（兜底即时生效，模型结果异步覆盖）
    if (source === 'user') host.titleGen.maybeGenerate(sessionId, text, attachments, opts.providerIdOverride)
    host.broadcast({ type: 'run', sessionId, runId, status: 'running' })

    const loop = async () => {
      let stopReason: any = 'stop'
      let finalText = ''
      let errorText: string | undefined
      try {
        if (!provider) throw new Error('未配置 provider：请在设置页添加并选择')
        // 不设步数上限；由用户中断 / soft 停止 / provider 错误终止
        while (true) {
          this.drainInjections(sessionId, runId)
          if (active.soft) { stopReason = 'interrupted'; break }
          const events = host.store.sessionEvents(sessionId)
          const thinking = provider.thinking !== 'off'
          const rendered = renderContext(events, {
            systemPrompt: this.systemPromptFor(sessionId, profile),
            capability: { thinking, reasoningPassback: provider.reasoningPassback, supportsTools: provider.supportsTools, vision: provider.vision },
            toolVersions: Object.fromEntries((rt.pinnedTools ?? []).map((t) => [t.name, t.version])),
            modelParams: { model: provider.model, ...profile.params, thinking: provider.thinking },
          })
          const tools = host.chatTools(sessionId)
          const body = buildRequestBody(provider, rendered.messages, tools.length ? tools : undefined, profile.params, true)
          // 发送体：图片占位 → data URL（日志仍存占位，保持逐消息去重）
          const sendBody = inlineBlobImages(body, (ref) => host.store.blobGetBytes(ref))
          // 存储瘦身：逐消息 CAS 去重（相同消息跨 step 共享 blob）
          const rawForLog = {
            ...body,
            ...(Array.isArray(body.messages) ? {
              messages: body.messages.map((m: any) => {
                const s = JSON.stringify(m)
                return s.length > 512 ? { $blob: host.store.blobPut(s) } : m
              }),
            } : {}),
          }
          host.commit([{ t: 'llm.request', ...base, payload: { ctxHash: rendered.ctxHash, model: provider.model, raw: rawForLog } }])
          const result = await streamChat(provider, sendBody, active.abort.signal, {
            onDelta: (kind, textDelta, callId) => host.broadcast({ type: 'delta', sessionId, runId, kind, text: textDelta, callId }),
            onRetry: (info) => host.broadcast({ type: 'llm-retry', sessionId, runId, ...info }),
          }, host.retryDelays)
          host.config.calibrate(provider.id, rendered.estimateTokens, result.usage.inputTokens)
          host.commit([{ t: 'llm.response', ...base, payload: { raw: result.message, usage: result.usage, stopReason: result.stopReason } }])
          if (active.soft) { stopReason = 'interrupted'; break }
          if (result.stopReason === 'error') {
            stopReason = 'error'
            errorText = 'provider 终止生成（content_filter 或流错误）'
            finalText = result.message.content
            break
          }
          if (result.message.tool_calls?.length) {
            await host.executeToolCalls(sessionId, runId, result.message.tool_calls, active)
            if (active.soft) { stopReason = 'interrupted'; break }
            continue
          }
          finalText = result.message.content
          stopReason = result.stopReason === 'length' ? 'length' : 'stop'
          if (stopReason === 'length') errorText = '输出达到 max_tokens 上限被截断，可在设置中调大'
          break
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || active.abort.signal.aborted) {
          stopReason = 'interrupted'
        } else {
          stopReason = 'error'
          errorText = String(err?.message ?? err)
        }
        // 补合成 result：所有 started 未 finished 的 tool（会话已删除则跳过）
        if (!host.closed) {
          try { if (host.store.getSession(sessionId)) this.synthesizeUnfinished(sessionId, runId, 'aborted') } catch {}
        }
      } finally {
        rt.activeRun = null
        rt.pinnedTools = null
        if (!host.closed) {
          host.commit([{ t: 'run.finished', ...base, payload: { stopReason, finalText, error: errorText } }])
          host.broadcast({ type: 'run', sessionId, runId: null, status: 'idle' })
          try { host.onRunSettled(sessionId, runId, stopReason, finalText || errorText || '') } catch {}
          // 队列推进
          setTimeout(() => { try { host.drainQueue(sessionId) } catch {} }, 0)
        }
        resolveDone()
      }
    }
    loop()
    return runId
  }

  synthesizeUnfinished(sessionId: string, runId: string, outcome: 'aborted' | 'indeterminate', detail?: string) {
    const host = this.host
    const proj = host.projection(sessionId)
    const events: NewEvent[] = []
    for (const [, tc] of proj.toolCalls) {
      if (tc.finishedSeq === undefined && proj.events.some((e) => e.runId === runId && e.t === 'tool.started' && (e.payload as any).callId === tc.callId)) {
        events.push({
          t: 'tool.finished', projectId: proj.events[0]?.projectId ?? '', sessionId, runId,
          payload: { callId: tc.callId, outcome, error: detail ?? (outcome === 'aborted' ? '执行被中断' : '结果未知') },
        })
      }
    }
    if (events.length) host.commit(events)
  }
}