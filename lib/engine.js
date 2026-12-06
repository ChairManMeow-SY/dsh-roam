/**
 * The roaming engine: publish a terminal snapshot, publish one local workspace,
 * import one remote workspace, or reconcile a shared one.
 *
 * Every operation is expressed as a report so the panel and the agent tool can
 * present the same outcome. All remote writes are idempotent per file hash, and
 * pull/two-way never delete local or remote files.
 *
 * @module @local/dsh-roam/lib/engine
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'

import { invalidateRemoteCache, listTerminals, listWorkspaces, readWorkspaceManifest, rosterRoot } from './catalog.js'
import { collectFiles, ensureDirectory, writeFileBelow } from './files.js'
import { buildInventory, compareInventory, inventorySummary, localWorkspaceRows } from './inventory.js'
import { environment, expandPath, formatBytes, remoteJoin, safeRelativePath, shortId, slugify } from './paths.js'
import { exportSessions, importSessions, sessionSummaries } from './sessions.js'

/** Modes a workspace selection may carry. */
export const MODES = ['off', 'push', 'pull', 'two-way']

/** A workspace id must be one safe remote path segment. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

/** Normalise one saved selection, tolerating older or partial state. */
export function normalizeSelection(value) {
  const mode = MODES.includes(value?.mode) ? value.mode : 'off'
  return {
    mode,
    files: value?.files !== false,
    sessions: value?.sessions !== false,
  }
}

/** The machine name used for slots and conflict copies. */
export function machineName(config) {
  const chosen = String(config?.machineName ?? '').trim()
  if (chosen !== '') return chosen.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
  return slugify(hostname(), 'terminal')
}

/** Normalise the configured remote root. */
export function rootOf(config) {
  return rosterRoot(config)
}

/** Validate a workspace id before it becomes a remote folder name. */
function remoteFolder(id) {
  const text = String(id ?? '')
  return ID_PATTERN.test(text) ? text : null
}

/** Build a manifest file entry list from a possibly hostile manifest. */
function manifestEntries(manifest) {
  const rows = manifest?.files?.entries
  if (!Array.isArray(rows)) return []
  const out = []
  for (const row of rows) {
    const path = safeRelativePath(row?.path)
    if (path === null || path === '') continue
    if (typeof row?.sha256 !== 'string' || row.sha256.length !== 64) continue
    out.push({
      path,
      size: Number(row?.size) || 0,
      sha256: row.sha256,
    })
  }
  return out
}

/** Files in a manifest that are safe to import. */
function safeSessionRows(manifest) {
  const rows = manifest?.sessions
  return Array.isArray(rows)
    ? rows.filter(row => typeof row?.id === 'string' && row.id !== '')
    : []
}

/** Resolve the local directory a remote workspace should use. */
async function resolveLocalDirectory(ctx, config, state, manifest) {
  const registry = ctx.get('workspaceRegistry')
  const linked = state.links?.[manifest.id] ?? Object.values(state.links ?? {}).find(link => link?.remoteId === manifest.id)
  if (linked?.localPath !== undefined) {
    const info = await localWorkspaceRows(ctx).catch(() => [])
    const found = info.find(workspace => workspace.id === linked.localId)
    if (found !== undefined) return { path: found.path, workspace: found, reused: true }
    // A linked path that still exists can be re-registered below.
    return { path: linked.localPath, workspace: null, reused: false }
  }
  const hint = typeof manifest.localPathHint === 'string' ? manifest.localPathHint : ''
  if (hint !== '') {
    const rows = await localWorkspaceRows(ctx)
    const byPath = rows.find(workspace => workspace.path === hint)
    if (byPath !== undefined) return { path: byPath.path, workspace: byPath, reused: true }
    if (registry !== undefined && typeof registry.resolveByPath === 'function') {
      try {
        const resolved = await registry.resolveByPath(hint)
        if (resolved !== undefined) {
          return {
            path: resolved.path,
            workspace: {
              id: resolved.id,
              title: resolved.title,
              path: resolved.path,
              sessionIds: [...resolved.sessionIds],
            },
            reused: true,
          }
        }
      } catch {
        // The hinted directory does not exist on this machine; use the roaming root.
      }
    }
  }
  const root = expandPath(config?.workspaceRoot ?? '') || join(environment().home, 'DSH-Workspaces')
  const base = join(root, slugify(manifest.title ?? 'workspace'))
  const existing = await localWorkspaceRows(ctx).catch(() => [])
  const clash = existing.find(workspace => workspace.path === base)
  // A same-named directory that is not linked to this remote workspace must
  // never be used as the destination: download into a suffixed sibling instead.
  if (clash !== undefined) {
    return { path: `${base}-${String(manifest.id).slice(0, 8)}`, workspace: null, reused: false }
  }
  return { path: base, workspace: null, reused: false }
}

/** Ensure a workspace registration exists for a local directory. */
async function ensureWorkspace(ctx, localPath, title) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) {
    return { workspace: null, warning: '当前运行环境没有工作区注册服务，文件已同步但没有登记工作区。' }
  }
  try {
    const existing = await registry.resolveByPath(localPath)
    if (existing !== undefined) {
      return {
        workspace: {
          id: existing.id,
          title: existing.title,
          path: existing.path,
          sessionIds: [...existing.sessionIds],
        },
        warning: '',
      }
    }
  } catch {
    // Directory does not exist yet; create it below.
  }
  await ensureDirectory(localPath)
  try {
    const created = await registry.create(localPath, title)
    return {
      workspace: {
        id: created.id,
        title: created.title,
        path: created.path,
        sessionIds: [...created.sessionIds],
      },
      warning: '',
    }
  } catch (error) {
    return { workspace: null, warning: `登记工作区失败：${error?.message ?? error}` }
  }
}

/** Upload one file only when its remote copy is missing or different. */
async function uploadIfChanged(client, remoteBase, entry, remoteSha, report) {
  if (remoteSha === entry.sha256) {
    report.unchanged += 1
    return
  }
  if (report.dryRun === true) {
    report.uploaded += 1
    report.bytes += entry.size
    return
  }
  const bytes = await readFile(entry.abs)
  await client.put(remoteJoin(remoteBase, entry.path), bytes)
  report.uploaded += 1
  report.bytes += bytes.byteLength
}

/** Download one file, protecting an existing different local copy. */
async function downloadOne(client, remoteBase, entry, destination, options) {
  const bytes = await client.getBytes(remoteJoin(remoteBase, entry.path))
  if (bytes === null) return { status: 'missing' }
  if (options.dryRun) return { status: 'download', bytes: bytes.byteLength }
  if (options.conflict !== true) {
    await writeFileBelow(destination, entry.path, bytes)
    return { status: 'download', bytes: bytes.byteLength }
  }
  const suffix = String(entry.sha256 ?? '').slice(0, 8) || 'remote'
  const conflictPath = `${entry.path}.roam-conflict-${options.machine}-${suffix}`
  await writeFileBelow(destination, conflictPath, bytes)
  return { status: 'conflict', bytes: bytes.byteLength, conflictPath }
}

/** Read a remote session bundle as text. */
async function downloadSession(client, remoteBase, id) {
  return await client.getText(remoteJoin(remoteBase, 'sessions', `${id}.jsonl`))
}

/** Export and upload the local sessions of one workspace. */
async function pushSessions(ctx, client, remoteBase, workspace, remoteManifest, selection, config, report) {
  if (selection.sessions !== true || workspace === null) return []
  const ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
  const exported = await exportSessions(ctx, ids, { maxSessionMB: config?.maxSessionMB ?? 16 })
  report.warnings.push(...exported.warnings)
  const remoteById = new Map(safeSessionRows(remoteManifest).map(row => [row.id, row]))
  for (const bundle of exported.bundles) {
    const known = remoteById.get(bundle.id)
    if (known?.sha256 === bundle.sha256) {
      continue
    }
    if (known !== undefined && known.sha256 !== bundle.sha256) {
      report.warnings.push(`远端已有同名会话 ${bundle.id}，本次以本机版本覆盖。`)
    }
    if (!report.dryRun) {
      await client.put(remoteJoin(remoteBase, 'sessions', `${bundle.id}.jsonl`), bundle.content, 'application/x-ndjson')
    }
    report.sessionsUploaded += 1
    report.bytes += bundle.bytes
  }
  return sessionSummaries(exported.bundles)
}

/** Merge local session summaries with remote-only ones. */
function mergeSessionSummaries(local, remote) {
  const byId = new Map()
  for (const row of safeSessionRows(remote)) byId.set(row.id, row)
  for (const row of local) byId.set(row.id, row)
  return [...byId.values()]
}

/** Build and publish one local workspace. */
async function pushWorkspace(ctx, config, state, client, local, selection, options) {
  const root = rootOf(config)
  const remoteId = remoteFolder(state.links?.[local.id]?.remoteId ?? local.id)
  if (remoteId === null) throw new Error(`工作区 id 不能作为远端目录名：${local.id}`)
  const remoteBase = remoteJoin(root, 'workspaces', remoteId)
  const filesBase = remoteJoin(remoteBase, 'files')
  const existing = await readWorkspaceManifest(client, root, remoteId)
  const existingFiles = new Map(manifestEntries(existing).map(entry => [entry.path, entry.sha256]))
  const report = {
    id: remoteId,
    localId: local.id,
    title: local.title,
    mode: options.mode,
    action: 'push',
    localPath: local.path,
    uploaded: 0,
    downloaded: 0,
    unchanged: 0,
    sessionsUploaded: 0,
    sessionsImported: 0,
    sessionsReattached: 0,
    conflicts: 0,
    files: 0,
    bytes: 0,
    localFiles: 0,
    manifestSessions: [],
    warnings: [],
    error: '',
    dryRun: options.dryRun === true,
  }

  let entries = []
  if (selection.files === true) {
    const collected = await collectFiles(local.path, config)
    entries = collected.entries
    for (const skipped of collected.skipped) {
      report.warnings.push(`跳过 ${skipped.path}：${skipped.reason}`)
    }
    if (collected.truncated) report.warnings.push('文件数量或体积达到上限，超过部分未同步。')
    report.localFiles = entries.length
    for (const entry of entries) {
      const known = existingFiles.get(entry.path)
      await uploadIfChanged(client, filesBase, entry, known, report)
    }
  } else {
    // Turning file sync off must not erase the remote manifest's file list.
    entries = manifestEntries(existing).map(entry => ({
      ...entry,
      abs: join(local.path, ...entry.path.split('/')),
    }))
    report.files = entries.length
  }

  const exported = selection.sessions === true
    ? await exportSessions(ctx, local.sessionIds ?? [], { maxSessionMB: config?.maxSessionMB ?? 16 })
    : { bundles: [], warnings: [] }
  report.warnings.push(...exported.warnings)
  const remoteById = new Map(safeSessionRows(existing).map(row => [row.id, row]))
  for (const bundle of exported.bundles) {
    const known = remoteById.get(bundle.id)
    if (known?.sha256 === bundle.sha256) continue
    if (!options.dryRun) {
      await client.put(remoteJoin(remoteBase, 'sessions', `${bundle.id}.jsonl`), bundle.content, 'application/x-ndjson')
    }
    report.sessionsUploaded += 1
    report.bytes += bundle.bytes
  }
  report.manifestSessions = mergeSessionSummaries(sessionSummaries(exported.bundles), existing)

  const inventory = await buildInventory(ctx, {
    terminalId: state.terminalId,
    machineName: machineName(config),
    workspaceRoot: config?.workspaceRoot ?? '',
  })
  const manifest = {
    version: 1,
    id: remoteId,
    title: local.title,
    localPathHint: local.path,
    origin: {
      terminalId: state.terminalId,
      machineName: machineName(config),
      hostname: inventory.os.hostname,
      platform: inventory.os.platform,
    },
    publishedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    environment: {
      platform: inventory.os.platform,
      arch: inventory.os.arch,
      node: inventory.runtime.node,
      dsh: inventory.runtime.dsh,
      profile: inventory.runtime.profile,
      plugins: inventory.plugins.map(plugin => `${plugin.name}@${plugin.version}`),
    },
    files: {
      count: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
      entries: entries.map(entry => ({ path: entry.path, size: entry.size, sha256: entry.sha256 })),
    },
    sessions: report.manifestSessions,
  }
  if (!options.dryRun) {
    await client.putJson(remoteJoin(remoteBase, 'manifest.json'), manifest)
  }
  report.files = entries.length
  if (options.dryRun) {
    report.warnings.push('预演：未写入远端。')
  } else {
    state.links[local.id] = {
      remoteId,
      localId: local.id,
      localPath: local.path,
      title: local.title,
      direction: options.mode,
      linkedAt: new Date().toISOString(),
    }
    state.bases[remoteId] = {
      files: Object.fromEntries(entries.map(entry => [entry.path, entry.sha256])),
      syncedAt: new Date().toISOString(),
      machine: machineName(config),
    }
  }
  return report
}

/**
 * Reconcile one workspace's session list with the remote manifest.
 *
 * `workspace.sessionIds` is a live projection and can be stale right after a
 * session is deleted: the log may already be gone while the projection still
 * names it, and a session whose log survived a UI "delete" may instead be
 * detached from the workspace. Presence therefore comes from
 * `sessionPersistence.stat`; an existing log is re-attached, a missing log is
 * downloaded and recreated.
 */
async function pullSessions(ctx, config, client, remoteBase, workspace, manifest, options) {
  const rows = safeSessionRows(manifest)
  const warnings = []
  const persistence = ctx.get('sessionPersistence')
  const registry = ctx.get('workspaceRegistry')
  const entity = workspace?.id !== undefined && registry !== undefined && typeof registry.get === 'function'
    ? registry.get(workspace.id)
    : undefined
  const attached = new Set(workspace?.sessionIds ?? [])
  const reattached = []
  const pending = []

  for (const row of rows) {
    let snapshot
    if (persistence !== undefined && typeof persistence.stat === 'function') {
      try {
        snapshot = await persistence.stat(row.id)
      } catch {
        snapshot = undefined
      }
    } else if (attached.has(row.id)) {
      continue
    }
    if (snapshot !== undefined) {
      if (attached.has(row.id)) continue
      if (entity === undefined) {
        warnings.push(`会话 ${row.id} 已在本机，但当前没有工作区注册服务，未能恢复关联。`)
        continue
      }
      const cwd = String(snapshot.header?.cwd ?? '')
      if (workspace?.path !== undefined && cwd !== '' && cwd !== workspace.path) {
        warnings.push(`会话 ${row.id} 的本地路径是 ${cwd}，与工作区 ${workspace.path} 不同，未自动恢复。`)
        continue
      }
      if (options.dryRun) {
        reattached.push(row.id)
        continue
      }
      try {
        await entity.attachSession(row.id)
        attached.add(row.id)
        reattached.push(row.id)
      } catch (error) {
        warnings.push(`恢复会话 ${row.id} 到工作区失败：${error?.message ?? error}`)
      }
      continue
    }
    pending.push(row)
  }

  if (pending.length === 0) return { imported: [], reattached, warnings }
  const bundles = []
  for (const row of pending) {
    if (options.dryRun) {
      bundles.push({ id: row.id, text: '' })
      continue
    }
    const text = await downloadSession(client, remoteBase, row.id)
    if (text === null) {
      warnings.push(`远端缺少会话文件：${row.id}`)
      continue
    }
    bundles.push({ id: row.id, text })
  }
  if (options.dryRun) {
    return {
      imported: pending.map(row => ({ id: row.id, events: row.eventCount ?? 0 })),
      reattached,
      warnings,
    }
  }
  const result = await importSessions(ctx, {
    localPath: workspace?.path ?? '',
    sessions: bundles,
    maxSessionMB: config?.maxSessionMB ?? 16,
  })
  for (const skip of result.skipped) {
    warnings.push(`跳过会话 ${skip.id}：${skip.reason}`)
  }
  // A freshly created log is not automatically part of the workspace's durable
  // session order; attach it so the sidebar lists the restored conversation.
  if (entity !== undefined) {
    for (const one of result.imported) {
      if (attached.has(one.id)) continue
      try {
        await entity.attachSession(one.id)
        attached.add(one.id)
      } catch (error) {
        warnings.push(`会话 ${one.id} 已导入，但关联回工作区失败：${error?.message ?? error}`)
      }
    }
  }
  return { imported: result.imported, reattached, warnings: [...warnings, ...result.warnings] }
}

/** Pull one remote workspace into a local directory and register it. */
async function pullWorkspace(ctx, config, state, client, manifest, selection, options) {
  const root = rootOf(config)
  const remoteId = remoteFolder(manifest.id)
  if (remoteId === null) throw new Error(`远端工作区 id 不合法：${manifest.id}`)
  const remoteBase = remoteJoin(root, 'workspaces', remoteId)
  const filesBase = remoteJoin(remoteBase, 'files')
  const remoteEntries = manifestEntries(manifest)
  const base = state.bases[remoteId]?.files ?? {}
  const machine = machineName(config)
  const report = {
    id: remoteId,
    localId: '',
    title: String(manifest.title ?? remoteId),
    mode: options.mode,
    action: 'pull',
    localPath: '',
    uploaded: 0,
    downloaded: 0,
    unchanged: 0,
    sessionsUploaded: 0,
    sessionsImported: 0,
    conflicts: 0,
    files: remoteEntries.length,
    bytes: 0,
    localFiles: 0,
    warnings: [],
    error: '',
    dryRun: options.dryRun === true,
  }

  const target = await resolveLocalDirectory(ctx, config, state, manifest)
  const localPath = target.path
  report.localPath = localPath
  if (!options.dryRun) await ensureDirectory(localPath)

  for (const entry of remoteEntries) {
    const localSha = await localFileSha(localPath, entry.path)
    if (localSha === entry.sha256) {
      report.unchanged += 1
      continue
    }
    if (localSha === undefined) {
      // A known deletion stays deleted: two-way never resurrects a locally
      // removed file whose base entry is still present.
      if (options.mode === 'two-way' && base[entry.path] !== undefined) {
        report.warnings.push(`本地已删除 ${entry.path}，按不传播删除处理，保留远端。`)
        continue
      }
      const result = await downloadOne(client, filesBase, entry, localPath, {
        dryRun: options.dryRun,
        machine,
      })
      if (result.status === 'download') {
        report.downloaded += 1
        report.bytes += result.bytes ?? 0
      } else if (result.status === 'conflict') {
        report.conflicts += 1
        report.warnings.push(`冲突：${entry.path} 已另存为 ${result.conflictPath}`)
      }
      continue
    }
    if (base[entry.path] === localSha) {
      const result = await downloadOne(client, filesBase, entry, localPath, {
        dryRun: options.dryRun,
        machine,
      })
      if (result.status === 'download') {
        report.downloaded += 1
        report.bytes += result.bytes ?? 0
      } else if (result.status === 'conflict') {
        report.conflicts += 1
        report.warnings.push(`冲突：${entry.path} 已另存为 ${result.conflictPath}`)
      }
      continue
    }
    // No usable base, or the local copy changed independently.
    const result = await downloadOne(client, filesBase, entry, localPath, {
      dryRun: options.dryRun,
      conflict: true,
      machine,
    })
    if (result.status === 'conflict') {
      report.conflicts += 1
      report.warnings.push(`冲突：${entry.path} 本地内容不同，远端版本已另存为 ${result.conflictPath}`)
    }
  }

  let workspace = target.workspace
  if (!options.dryRun) {
    const ensured = await ensureWorkspace(ctx, localPath, String(manifest.title ?? remoteId))
    workspace = ensured.workspace ?? workspace
    if (ensured.warning !== '') report.warnings.push(ensured.warning)
    if (workspace !== null) report.localId = workspace.id
  } else {
    report.localId = target.workspace?.id ?? ''
  }

  if (selection.sessions === true) {
    const sessions = await pullSessions(ctx, config, client, remoteBase,
      workspace ?? (localPath === '' ? null : { path: localPath, sessionIds: [] }), manifest, options)
    report.sessionsImported = sessions.imported.length
    report.sessionsReattached = sessions.reattached.length
    report.warnings.push(...sessions.warnings)
  }

  if (!options.dryRun) {
    // Record the link even when the profile has no workspace registry: the
    // directory exists and later runs must not download into a second copy.
    const linkKey = workspace?.id ?? remoteId
    state.links[linkKey] = {
      remoteId,
      localId: workspace?.id ?? '',
      localPath,
      title: String(manifest.title ?? remoteId),
      direction: options.mode,
      createdByRoam: target.workspace === null,
      linkedAt: new Date().toISOString(),
    }
    const nextFiles = { ...base }
    for (const entry of remoteEntries) nextFiles[entry.path] = entry.sha256
    state.bases[remoteId] = {
      files: nextFiles,
      syncedAt: new Date().toISOString(),
      machine,
    }
  }
  return report
}

/** Read a local file's sha256, returning undefined when the file is absent. */
async function localFileSha(root, relativePath) {
  try {
    const bytes = await readFile(join(root, ...safeRelativePath(relativePath).split('/')))
    return createHash('sha256').update(bytes).digest('hex')
  } catch {
    return undefined
  }
}

/** Reconcile one local workspace with its remote manifest. */
async function twoWayWorkspace(ctx, config, state, client, local, manifest, selection, options) {
  const root = rootOf(config)
  const remoteId = remoteFolder(manifest?.id ?? state.links?.[local.id]?.remoteId ?? local.id)
  if (remoteId === null) throw new Error(`工作区 id 不能作为远端目录名：${local.id}`)
  const remoteBase = remoteJoin(root, 'workspaces', remoteId)
  const filesBase = remoteJoin(remoteBase, 'files')
  const base = state.bases[remoteId]?.files ?? {}
  const machine = machineName(config)
  const remoteEntries = manifestEntries(manifest)
  const remoteByPath = new Map(remoteEntries.map(entry => [entry.path, entry]))
  const collected = selection.files === true
    ? await collectFiles(local.path, config)
    : { entries: [], skipped: [], truncated: false }
  const localByPath = new Map(collected.entries.map(entry => [entry.path, entry]))
  const report = {
    id: remoteId,
    localId: local.id,
    title: local.title,
    mode: options.mode,
    action: 'two-way',
    localPath: local.path,
    uploaded: 0,
    downloaded: 0,
    unchanged: 0,
    sessionsUploaded: 0,
    sessionsImported: 0,
    conflicts: 0,
    files: new Set([...localByPath.keys(), ...remoteByPath.keys()]).size,
    bytes: 0,
    localFiles: localByPath.size,
    warnings: [],
    error: '',
    dryRun: options.dryRun === true,
  }
  for (const skipped of collected.skipped) report.warnings.push(`跳过 ${skipped.path}：${skipped.reason}`)
  if (collected.truncated) report.warnings.push('文件数量或体积达到上限，超过部分未参与对账。')

  const paths = new Set([...localByPath.keys(), ...remoteByPath.keys()])
  const nextBase = { ...base }
  for (const path of paths) {
    if (selection.files !== true) break
    const localEntry = localByPath.get(path)
    const remoteEntry = remoteByPath.get(path)
    const localSha = localEntry?.sha256
    const remoteSha = remoteEntry?.sha256
    const known = base[path]
    if (localSha !== undefined && remoteSha !== undefined && localSha === remoteSha) {
      report.unchanged += 1
      nextBase[path] = localSha
      continue
    }
    if (localSha !== undefined && remoteSha === undefined) {
      if (known === undefined || localSha !== known) {
        await uploadIfChanged(client, filesBase, localEntry, undefined, report)
        nextBase[path] = localSha
      } else {
        // Local unchanged but the remote file disappeared: deletion is not
        // propagated, so keep both sides as they are.
        report.warnings.push(`远端缺少 ${path}，按不传播删除处理。`)
      }
      continue
    }
    if (localSha === undefined && remoteSha !== undefined) {
      if (known !== undefined) {
        // Local deletion meeting an unchanged remote copy stays a deletion.
        if (known === remoteSha) {
          report.warnings.push(`本地已删除 ${path}，保留远端。`)
          continue
        }
        const result = await downloadOne(client, filesBase, remoteEntry, local.path, {
          dryRun: options.dryRun,
          conflict: true,
          machine,
        })
        if (result.status === 'conflict') {
          report.conflicts += 1
          report.warnings.push(`本地已删除但远端已更新：${path}，远端版本另存为 ${result.conflictPath}`)
        }
        continue
      }
      const result = await downloadOne(client, filesBase, remoteEntry, local.path, {
        dryRun: options.dryRun,
        machine,
      })
      if (result.status === 'download') {
        report.downloaded += 1
        report.bytes += result.bytes ?? 0
        nextBase[path] = remoteSha
      }
      continue
    }
    if (localSha !== undefined && remoteSha !== undefined) {
      if (known === localSha) {
        const result = await downloadOne(client, filesBase, remoteEntry, local.path, {
          dryRun: options.dryRun,
          machine,
        })
        if (result.status === 'download') {
          report.downloaded += 1
          report.bytes += result.bytes ?? 0
          nextBase[path] = remoteSha
        }
        continue
      }
      if (known === remoteSha) {
        await uploadIfChanged(client, filesBase, localEntry, remoteSha, report)
        nextBase[path] = localSha
        continue
      }
      // Both sides changed, or no baseline exists: keep local, save remote aside.
      const result = await downloadOne(client, filesBase, remoteEntry, local.path, {
        dryRun: options.dryRun,
        conflict: true,
        machine,
      })
      if (result.status === 'conflict') {
        report.conflicts += 1
        report.warnings.push(`冲突：${path} 双方都改过，远端版本另存为 ${result.conflictPath}`)
      }
      nextBase[path] = localSha
      continue
    }
  }

  const pushedSessions = await pushSessions(ctx, client, remoteBase, local, manifest, selection, config, report)
  if (selection.sessions === true) {
    const pulled = await pullSessions(ctx, config, client, remoteBase, local, manifest, options)
    report.sessionsImported = pulled.imported.length
    report.sessionsReattached = pulled.reattached.length
    report.warnings.push(...pulled.warnings)
  }
  report.manifestSessions = mergeSessionSummaries(pushedSessions, manifest)

  if (!options.dryRun) {
    const inventory = await buildInventory(ctx, {
      terminalId: state.terminalId,
      machineName: machine,
      workspaceRoot: config?.workspaceRoot ?? '',
    })
    const nextManifest = {
      version: 1,
      id: remoteId,
      title: local.title,
      localPathHint: local.path,
      origin: {
        terminalId: state.terminalId,
        machineName: machine,
        hostname: inventory.os.hostname,
        platform: inventory.os.platform,
      },
      publishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      environment: {
        platform: inventory.os.platform,
        arch: inventory.os.arch,
        node: inventory.runtime.node,
        dsh: inventory.runtime.dsh,
        profile: inventory.runtime.profile,
        plugins: inventory.plugins.map(plugin => `${plugin.name}@${plugin.version}`),
      },
      files: selection.files === true
        ? {
          count: localByPath.size,
          bytes: [...localByPath.values()].reduce((sum, entry) => sum + entry.size, 0),
          entries: [...localByPath.values()].map(entry => ({ path: entry.path, size: entry.size, sha256: entry.sha256 })),
        }
        : {
          count: remoteEntries.length,
          bytes: remoteEntries.reduce((sum, entry) => sum + entry.size, 0),
          entries: remoteEntries,
        },
      sessions: report.manifestSessions,
    }
    await client.putJson(remoteJoin(remoteBase, 'manifest.json'), nextManifest)
    state.links[local.id] = {
      remoteId,
      localId: local.id,
      localPath: local.path,
      title: local.title,
      direction: options.mode,
      linkedAt: new Date().toISOString(),
    }
    state.bases[remoteId] = {
      files: nextBase,
      syncedAt: new Date().toISOString(),
      machine,
    }
  }
  return report
}

/** Publish this terminal's inventory snapshot. */
export async function publishTerminal(ctx, config, state, client, options = {}) {
  const root = rootOf(config)
  const machine = machineName(config)
  const inventory = await buildInventory(ctx, {
    terminalId: state.terminalId,
    machineName: machine,
    workspaceRoot: config?.workspaceRoot ?? '',
  })
  const report = {
    terminalId: state.terminalId,
    machineName: machine,
    published: false,
    pluginCount: inventory.plugins.length,
    workspaceCount: inventory.workspaces.length,
    dryRun: options.dryRun === true,
    warnings: [],
  }
  if (client === null) {
    report.warnings.push('尚未配置 WebDAV 地址，终端信息没有发布。')
    return report
  }
  if (!options.dryRun) {
    await client.putJson(remoteJoin(root, 'terminals', `${state.terminalId}.json`), inventory)
    state.lastPublishAt = new Date().toISOString()
    report.published = true
  } else {
    report.warnings.push('预演：未写入远端。')
  }
  return report
}

/** Read the remote roster plus this terminal, for the 终端 page. */
export async function readFleet(ctx, config, state, client, options = {}) {
  const root = rootOf(config)
  const inventory = await buildInventory(ctx, {
    terminalId: state.terminalId,
    machineName: machineName(config),
    workspaceRoot: config?.workspaceRoot ?? '',
  })
  const remote = client === null ? [] : await listTerminals(client, root, { fresh: options.fresh === true })
  const terminals = remote
    .filter(row => row?.terminalId !== state.terminalId)
    .map(row => ({
      ...inventorySummary(row),
      comparison: compareInventory(inventory, row),
    }))
  return {
    self: {
      ...inventorySummary(inventory),
      publishedAt: state.lastPublishAt || '',
      inventory,
    },
    terminals,
    configured: client !== null,
    root,
    refreshedAt: new Date().toISOString(),
    error: '',
  }
}

/** Layer a workspace catalogue for the 工作区 page. */
export async function readWorkspaceCatalogue(ctx, config, state, client, options = {}) {
  const root = rootOf(config)
  const localRows = await localWorkspaceRows(ctx)
  const remote = client === null ? [] : await listWorkspaces(client, root, { fresh: options.fresh === true })
  const linkedByRemote = new Map()
  for (const [localId, link] of Object.entries(state.links ?? {})) {
    if (link?.remoteId !== undefined) linkedByRemote.set(link.remoteId, { localId, ...link })
  }
  const remoteIds = new Set(remote.map(row => row.id))
  const rows = remote.map(manifest => {
    const link = linkedByRemote.get(manifest.id)
    const local = link === undefined ? undefined : localRows.find(workspace => workspace.id === link.localId)
    const selection = normalizeSelection(state.selections?.[manifest.id])
    return {
      id: manifest.id,
      title: String(manifest.title ?? manifest.id),
      origin: manifest.origin ?? {},
      updatedAt: manifest.updatedAt ?? manifest.publishedAt ?? '',
      publishedAt: manifest.publishedAt ?? '',
      files: Number(manifest.files?.count) || 0,
      bytes: Number(manifest.files?.bytes) || 0,
      sessions: safeSessionRows(manifest).length,
      localId: local?.id ?? link?.localId ?? '',
      localPath: local?.path ?? link?.localPath ?? '',
      localState: local !== undefined || link?.localPath !== undefined ? 'linked' : 'remote-only',
      selection,
    }
  })
  const localOnly = localRows
    .filter(workspace => !Object.values(state.links ?? {}).some(link => link?.localId === workspace.id && remoteIds.has(link.remoteId)))
    .map(workspace => ({
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      sessions: workspace.sessionIds.length,
      updatedAt: workspace.updatedAt ?? '',
      selection: normalizeSelection(state.selections?.[workspace.id]),
    }))
  return {
    configured: client !== null,
    root,
    connection: {
      url: String(config?.url ?? ''),
      remoteDir: root,
      workspaceRoot: expandPath(config?.workspaceRoot ?? '') || join(environment().home, 'DSH-Workspaces'),
      machineName: machineName(config),
      terminalId: state.terminalId,
    },
    workspaces: rows,
    localOnly,
    totals: {
      remote: rows.length,
      selected: rows.filter(row => row.selection.mode !== 'off').length,
      linked: rows.filter(row => row.localState === 'linked').length,
      bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    },
    refreshedAt: new Date().toISOString(),
    error: '',
  }
}

/**
 * Run the saved selections (or an explicit subset) against the remote.
 * @param ctx - Host context.
 * @param config - plain configuration.
 * @param state - durable roaming state, mutated unless `dryRun`.
 * @param client - WebDAV client, or `null` for a local preview.
 * @param options - `ids`, `dryRun`, `mode` override, `fresh`.
 */
export async function run(ctx, config, state, client, options = {}) {
  const root = rootOf(config)
  const machine = machineName(config)
  const dryRun = options.dryRun === true
  const report = {
    ok: true,
    dryRun,
    machine,
    root,
    startedAt: new Date().toISOString(),
    finishedAt: '',
    terminal: null,
    workspaces: [],
    totals: {
      workspaces: 0,
      uploaded: 0,
      downloaded: 0,
      unchanged: 0,
      files: 0,
      bytes: 0,
      sessionsUploaded: 0,
      sessionsImported: 0,
      sessionsReattached: 0,
      conflicts: 0,
    },
    warnings: [],
    errors: [],
  }
  if (client === null) {
    report.ok = false
    report.errors.push('尚未配置 WebDAV 地址。')
    report.finishedAt = new Date().toISOString()
    return report
  }
  const only = Array.isArray(options.ids) && options.ids.length > 0 ? new Set(options.ids) : null
  const localRows = await localWorkspaceRows(ctx)
  const remote = await listWorkspaces(client, root, { fresh: options.fresh === true })
  const remoteById = new Map(remote.map(row => [row.id, row]))
  const localById = new Map(localRows.map(row => [row.id, row]))

  // Every selected remote workspace, every selected local workspace, and any
  // explicit id from the caller.
  const targets = new Map()
  for (const [id, raw] of Object.entries(state.selections ?? {})) {
    const selection = normalizeSelection(raw)
    if (selection.mode === 'off') continue
    if (only !== null && !only.has(id)) continue
    targets.set(id, { id, selection })
  }
  if (only !== null) {
    for (const id of only) {
      if (!targets.has(id)) targets.set(id, { id, selection: normalizeSelection(undefined) })
    }
  }
  if (options.mode !== undefined && MODES.includes(options.mode)) {
    for (const target of targets.values()) target.selection = { ...target.selection, mode: options.mode }
  }
  if (targets.size === 0) {
    // A push-only convenience: if the caller named local ids, infer push.
    for (const id of only ?? []) {
      if (localById.has(id)) targets.set(id, { id, selection: { mode: 'push', files: true, sessions: true } })
    }
  }

  let published = null
  if (!dryRun) {
    try {
      published = await publishTerminal(ctx, config, state, client, { dryRun: false })
    } catch (error) {
      report.warnings.push(`发布终端信息失败：${error?.message ?? error}`)
    }
  } else {
    published = await publishTerminal(ctx, config, state, client, { dryRun: true })
  }
  report.terminal = published

  for (const target of targets.values()) {
    const mode = target.selection.mode
    if (mode === 'off') continue
    const link = state.links?.[target.id]
      ?? Object.entries(state.links ?? {}).find(([, value]) => value?.remoteId === target.id)?.[1]
    const storedLocal = link?.localId ? localById.get(link.localId) : localById.get(target.id)
    // A link without a registry row still names a directory this plugin manages.
    const local = storedLocal
      ?? (link?.localPath !== undefined
        ? { id: link.remoteId ?? target.id, title: link.title ?? target.id, path: link.localPath, sessionIds: [] }
        : undefined)
    const manifest = remoteById.get(link?.remoteId ?? target.id) ?? null
    try {
      let result
      if (mode === 'push') {
        if (local === undefined) throw new Error('本机没有这个工作区，无法上传。')
        result = await pushWorkspace(ctx, config, state, client, local, target.selection, { mode, dryRun })
      } else if (mode === 'pull') {
        if (manifest === null) throw new Error('远端没有这个工作区，无法下载。')
        result = await pullWorkspace(ctx, config, state, client, manifest, target.selection, { mode, dryRun })
      } else {
        if (local !== undefined && manifest !== null) {
          result = await twoWayWorkspace(ctx, config, state, client, local, manifest, target.selection, { mode, dryRun })
        } else if (local !== undefined) {
          result = await pushWorkspace(ctx, config, state, client, local, target.selection, { mode, dryRun })
          result.warnings.push('远端还没有这个工作区，本次以本机内容创建。')
        } else if (manifest !== null) {
          result = await pullWorkspace(ctx, config, state, client, manifest, target.selection, { mode, dryRun })
          result.warnings.push('本机还没有这个工作区，本次以远端内容创建。')
        } else {
          throw new Error('本机和远端都没有这个工作区。')
        }
      }
      report.workspaces.push(result)
    } catch (error) {
      report.ok = false
      report.errors.push(`${target.id}：${error?.message ?? error}`)
      report.workspaces.push({
        id: target.id,
        title: String(remoteById.get(target.id)?.title ?? target.id),
        mode,
        action: mode,
        error: String(error?.message ?? error),
        warnings: [],
      })
    }
  }

  for (const one of report.workspaces) {
    if (one.error) continue
    report.totals.workspaces += 1
    report.totals.uploaded += one.uploaded ?? 0
    report.totals.downloaded += one.downloaded ?? 0
    report.totals.unchanged += one.unchanged ?? 0
    report.totals.files += one.files ?? 0
    report.totals.bytes += one.bytes ?? 0
    report.totals.sessionsUploaded += one.sessionsUploaded ?? 0
    report.totals.sessionsImported += one.sessionsImported ?? 0
    report.totals.sessionsReattached += one.sessionsReattached ?? 0
    report.totals.conflicts += one.conflicts ?? 0
    report.warnings.push(...(one.warnings ?? []))
  }
  if (targets.size === 0) {
    report.warnings.push('还没有选择要同步的工作区。到「工作区」里给需要的工作区选一个方向。')
  }
  if (!dryRun) {
    state.lastSyncAt = new Date().toISOString()
    invalidateRemoteCache()
  }
  report.finishedAt = new Date().toISOString()
  return report
}

/** Render a report as the text the model reads. */
export function renderReport(report) {
  const verb = report.dryRun ? '预演' : '完成'
  const lines = [
    `${verb}：${report.totals.workspaces} 个工作区，上传 ${report.totals.uploaded} 个文件、`
    + `下载 ${report.totals.downloaded} 个，会话导出 ${report.totals.sessionsUploaded}、`
    + `导入 ${report.totals.sessionsImported}`
    + (report.totals.sessionsReattached > 0 ? `、恢复关联 ${report.totals.sessionsReattached}` : '')
    + (report.totals.bytes > 0 ? `，${formatBytes(report.totals.bytes)}` : '')
    + (report.totals.conflicts > 0 ? `，冲突 ${report.totals.conflicts}` : ''),
  ]
  if (report.terminal?.published === true) {
    lines.push(`终端信息已发布：${report.terminal.machineName}（${shortId(report.terminal.terminalId, 12)}）`)
  }
  for (const one of report.workspaces) {
    if (one.error) {
      lines.push(`- ${one.title}：失败 ${one.error}`)
      continue
    }
    const parts = []
    if (one.uploaded > 0) parts.push(`上传 ${one.uploaded}`)
    if (one.downloaded > 0) parts.push(`下载 ${one.downloaded}`)
    if (one.unchanged > 0) parts.push(`未变 ${one.unchanged}`)
    if (one.sessionsUploaded > 0) parts.push(`会话导出 ${one.sessionsUploaded}`)
    if (one.sessionsImported > 0) parts.push(`会话导入 ${one.sessionsImported}`)
    if (one.sessionsReattached > 0) parts.push(`会话恢复关联 ${one.sessionsReattached}`)
    if (parts.length === 0) parts.push('无变化')
    lines.push(`- ${one.title}（${one.mode}）：${parts.join('，')}`)
    for (const warning of one.warnings ?? []) lines.push(`  注意：${warning}`)
  }
  for (const warning of report.warnings) lines.push(`注意：${warning}`)
  for (const error of report.errors) lines.push(`失败：${error}`)
  return lines.join('\n')
}
