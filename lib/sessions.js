/**
 * Session history export and import through the durable session service.
 *
 * The remote artefact is the same unframed JSONL the store keeps before
 * compression: one header line followed by one event per line. Importing
 * recreates the session through `sessionPersistence.create`/`append`, so the
 * live header index, not a hand-written file, owns visibility.
 *
 * @module @local/dsh-roam/lib/sessions
 */
import { createHash } from 'node:crypto'

/** Read events in bounded pages so one enormous log cannot exhaust memory. */
const PAGE = 500

/** Parse a session bundle, treating malformed input as unusable. */
export function parseSessionText(text) {
  const lines = String(text ?? '').split('\n').filter(line => line.trim() !== '')
  if (lines.length === 0) return null
  let header
  try {
    header = JSON.parse(lines[0])
  } catch {
    return null
  }
  // Bundles written by older builds persisted `handle.header` verbatim, which
  // does not carry the on-disk `type: "session"` marker. Accept both shapes.
  if (typeof header?.id !== 'string') return null
  if (header.type !== undefined && header.type !== 'session') return null
  const events = []
  for (let index = 1; index < lines.length; index += 1) {
    try {
      const event = JSON.parse(lines[index])
      if (event === null || typeof event !== 'object' || typeof event.type !== 'string') return null
      events.push(event)
    } catch {
      return null
    }
  }
  return { header, events }
}

/** Render a header plus events back to the transport format. */
function renderSession(header, events) {
  // Match the on-disk artifact, whose first line is a `session` header record.
  const record = { ...header, type: 'session' }
  return `${[record, ...events].map(value => JSON.stringify(value)).join('\n')}\n`
}

/** Whether two event sequences are contiguous from zero. */
function contiguous(events) {
  return events.every((event, index) => Number(event?.seq) === index)
}

/**
 * Export the listed sessions as JSONL bundles.
 * @param ctx - Host context.
 * @param sessionIds - sessions to export.
 * @param options - `maxSessionMB` cap.
 */
export async function exportSessions(ctx, sessionIds, options = {}) {
  const persistence = ctx.get('sessionPersistence')
  const bundles = []
  const warnings = []
  if (persistence === undefined) {
    return { bundles, warnings: ['当前运行环境没有会话持久化服务，已跳过会话历史。'] }
  }
  const maxBytes = Math.max(1, Number(options.maxSessionMB ?? 16)) * 1024 * 1024
  for (const id of sessionIds ?? []) {
    let handle
    try {
      if (typeof persistence.stat === 'function' && await persistence.stat(id) === undefined) {
        warnings.push(`会话 ${id} 已不存在，跳过。`)
        continue
      }
      handle = await persistence.open(id, 'read')
      const events = []
      let offset = 0
      let oversize = false
      for (;;) {
        const result = await handle.read(offset, PAGE)
        const page = Array.isArray(result?.events) ? result.events : []
        if (page.length === 0) break
        for (const event of page) {
          events.push(event)
          if (JSON.stringify(event).length > maxBytes) {
            oversize = true
            break
          }
        }
        if (oversize) break
        offset += page.length
        if (offset > 200000) {
          warnings.push(`会话 ${id} 事件过多，只导出前 ${events.length} 条。`)
          break
        }
      }
      if (oversize) {
        warnings.push(`会话 ${id} 超过 ${options.maxSessionMB ?? 16} MB，跳过。`)
        continue
      }
      if (!contiguous(events)) {
        warnings.push(`会话 ${id} 的事件序号不连续，跳过。`)
        continue
      }
      const content = renderSession(handle.header, events)
      const bytes = Buffer.byteLength(content)
      if (bytes > maxBytes) {
        warnings.push(`会话 ${id} 超过 ${options.maxSessionMB ?? 16} MB，跳过。`)
        continue
      }
      bundles.push({
        id,
        header: handle.header,
        content,
        eventCount: events.length,
        bytes,
        sha256: createHash('sha256').update(content).digest('hex'),
      })
    } catch (error) {
      warnings.push(`读取会话 ${id} 失败：${error?.message ?? error}`)
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch {
          // A read handle has nothing to flush.
        }
      }
    }
  }
  return { bundles, warnings }
}

/**
 * Import session bundles into one local workspace.
 *
 * Existing session ids are left untouched: import never overwrites a live or
 * previously imported conversation.
 * @param ctx - Host context.
 * @param options - local workspace, absolute path, bundles, caps.
 */
export async function importSessions(ctx, options = {}) {
  const persistence = ctx.get('sessionPersistence')
  const imported = []
  const skipped = []
  const warnings = []
  if (persistence === undefined) {
    return { imported, skipped, warnings: ['当前运行环境没有会话持久化服务，已跳过会话导入。'] }
  }
  const maxBytes = Math.max(1, Number(options.maxSessionMB ?? 16)) * 1024 * 1024
  const localPath = String(options.localPath ?? '')
  for (const entry of options.sessions ?? []) {
    const bundle = entry.text !== undefined ? entry.text : entry.content
    const parsed = parseSessionText(bundle)
    if (parsed === null) {
      skipped.push({ id: entry.id, reason: '远端会话格式无法解析' })
      continue
    }
    const id = parsed.header.id
    if (Buffer.byteLength(String(bundle)) > maxBytes) {
      skipped.push({ id, reason: `超过 ${options.maxSessionMB ?? 16} MB` })
      continue
    }
    try {
      const existing = typeof persistence.stat === 'function' ? await persistence.stat(id) : undefined
      if (existing !== undefined) {
        skipped.push({ id, reason: '本机已有同 id 会话' })
        continue
      }
    } catch {
      // A stat failure should not prevent an attempt to create.
    }
    const { type: _type, ...headerFields } = parsed.header
    const header = {
      ...headerFields,
      // The imported conversation must belong to the local workspace path,
      // otherwise the workspace's header index never lists it.
      ...(localPath === '' ? {} : { cwd: localPath }),
    }
    let handle
    try {
      handle = await persistence.create(header)
      if (parsed.events.length > 0) await handle.append(parsed.events)
      await handle.flush()
      imported.push({ id, events: parsed.events.length })
    } catch (error) {
      warnings.push(`导入会话 ${id} 失败：${error?.message ?? error}`)
      skipped.push({ id, reason: '写入会话存储失败' })
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch {
          // Closing after a failed append is best-effort.
        }
      }
    }
  }
  return { imported, skipped, warnings }
}

/** Compact session rows for a workspace manifest. */
export function sessionSummaries(bundles) {
  return bundles.map(bundle => ({
    id: bundle.id,
    createdAt: Number(bundle.header?.createdAt ?? 0),
    eventCount: bundle.eventCount,
    bytes: bundle.bytes,
    sha256: bundle.sha256,
  }))
}
