/**
 * 终端漫游 (Workspace roaming): keep workspaces, session history, and the
 * plugin/environment inventory of several terminals in one WebDAV collection.
 *
 * The plugin deliberately owns very little configuration: the WebDAV endpoint,
 * limits, and local roots live in Config; per-workspace choices and durable
 * baselines live in a state file, because the set of workspaces changes while
 * the plugin runs.
 *
 * @module @local/dsh-roam
 */
import z from '@deepseek-ai/schemastery'

import { invalidateRemoteCache } from './lib/catalog.js'
import {
  MODES,
  machineName,
  normalizeSelection,
  publishTerminal,
  readFleet,
  readWorkspaceCatalogue,
  renderReport,
  rootOf,
  run,
} from './lib/engine.js'
import { environment, expandPath, loadState, saveState } from './lib/paths.js'
import { WebdavClient } from './lib/webdav.js'
import { DEFAULT_EXCLUDES } from './lib/files.js'

/** Services this plugin needs at registration time. */
export const inject = ['tools', 'connection']

/** Connection, local roots, and transfer limits. */
export const Config = z.object({
  url: z.string()
    .default('')
    .volatile()
    .description('WebDAV 集合地址，例如 https://nas.example.com/dav/dsh-roam。留空时只做本地预演。'),
  username: z.string().default('').volatile().description('WebDAV 用户名，匿名访问留空。'),
  password: z.string().default('').volatile().description('WebDAV 密码。'),
  remoteDir: z.string().default('dsh-roam').volatile().description('远端根目录下的漫游子目录名。'),
  machineName: z.string()
    .default('')
    .volatile()
    .description('设备名称（纯英文），用于终端识别和冲突副本命名。留空则从主机名生成。'),
  workspaceRoot: z.string()
    .default('')
    .volatile()
    .description('从其他终端下载工作区时使用的本地根目录。留空则用 DSH 主目录下的 DSH-Workspaces。'),
  maxFileMB: z.number().default(64).volatile().description('单文件体积上限（MB），超过则跳过并计入报告。'),
  maxTotalMB: z.number().default(512).volatile().description('单个工作区一次同步的总字节上限（MB）。'),
  maxSessionMB: z.number().default(16).volatile().description('单个会话历史文件体积上限（MB）。'),
  exclude: z.array(z.string())
    .default([])
    .volatile()
    .description('额外的忽略规则。支持 * 与 ?，以 / 结尾表示任意层级的目录名。'),
  dryRun: z.boolean().default(false).volatile().description('只计算差异、不写入远端，用于确认范围。'),
})

/**
 * Read the live Config into a plain object.
 * Every field is `.volatile()` so a save applies in place.
 * @param config - the volatile Config value.
 */
function readConfig(config) {
  const read = ref => (typeof ref?.get === 'function' ? ref.get() : ref)
  const exclusions = read(config?.exclude)
  return {
    url: String(read(config?.url) ?? '').trim(),
    // Leading/trailing whitespace is almost always an accidental paste artifact
    // (a tab or newline before the password) and makes Basic auth fail with 401.
    username: String(read(config?.username) ?? '').trim(),
    password: String(read(config?.password) ?? '').trim(),
    remoteDir: String(read(config?.remoteDir) ?? 'dsh-roam').trim() || 'dsh-roam',
    machineName: String(read(config?.machineName) ?? '').trim(),
    workspaceRoot: String(read(config?.workspaceRoot) ?? ''),
    maxFileMB: Number(read(config?.maxFileMB) ?? 64),
    maxTotalMB: Number(read(config?.maxTotalMB) ?? 512),
    maxSessionMB: Number(read(config?.maxSessionMB) ?? 16),
    exclude: Array.isArray(exclusions) ? exclusions.filter(value => typeof value === 'string') : [],
    dryRun: read(config?.dryRun) === true,
  }
}

/** Build a client for the configured destination, or `null` when no URL is set. */
function makeClient(config) {
  const url = String(config?.url ?? '').trim()
  if (url === '') return null
  return new WebdavClient({
    url,
    username: String(config?.username ?? '').trim(),
    password: String(config?.password ?? '').trim(),
  })
}

/** Escape a value for safe display in the model-facing text. */
function describeWorkspaceRow(row) {
  const selection = normalizeSelection(row.selection)
  const parts = [
    `${row.title}（${row.localState === 'linked' ? '本机已有' : '仅远端'}）`,
    `${row.files} 个文件 / ${row.sessions} 个会话`,
    `方向：${selection.mode}`,
    `来源：${row.origin?.machineName ?? '未知终端'}`,
  ]
  return parts.join('，')
}

/** Render the catalogue as text. */
function renderCatalogue(catalogue) {
  const lines = [
    `远程工作区 ${catalogue.totals.remote} 个，本机已关联 ${catalogue.totals.linked} 个，`
    + `已选择同步 ${catalogue.totals.selected} 个。`,
    `远端根：${catalogue.root}｜本地下载根：${catalogue.connection.workspaceRoot}`,
  ]
  for (const row of catalogue.workspaces) lines.push(`- ${describeWorkspaceRow(row)}`)
  for (const row of catalogue.localOnly) {
    lines.push(`- ${row.title}（仅本机）：${row.sessions} 个会话${row.selection.mode === 'off' ? '' : `，方向：${row.selection.mode}`}`)
  }
  if (catalogue.workspaces.length === 0 && catalogue.localOnly.length === 0) {
    lines.push('没有发现工作区。')
  }
  return lines.join('\n')
}

/** Render the fleet as text. */
function renderFleet(fleet) {
  const lines = [
    `本机：${fleet.self.machineName}（${fleet.self.platform} ${fleet.self.arch}，`
    + `${fleet.self.pluginCount} 个插件，${fleet.self.workspaceCount} 个工作区）`,
  ]
  if (fleet.terminals.length === 0) {
    lines.push('远端还没有其他终端。发布本机信息后，其他终端会出现在这里。')
  }
  for (const terminal of fleet.terminals) {
    const comparison = terminal.comparison
    const differences = comparison.plugins.missingHere.length
      + comparison.plugins.different.length
      + comparison.plugins.missingThere.length
      + comparison.environment.length
    lines.push(`- ${terminal.machineName}（${terminal.platform} ${terminal.arch}，`
      + `${terminal.pluginCount} 个插件，${terminal.workspaceCount} 个工作区）`
      + (differences === 0 ? '：与本机一致' : `：${differences} 处差异`))
    for (const plugin of comparison.plugins.missingHere) {
      lines.push(`  本机缺少插件：${plugin.name}${plugin.version ? `@${plugin.version}` : ''}`)
    }
    for (const plugin of comparison.plugins.different) {
      lines.push(`  版本不同：${plugin.name} 本机 ${plugin.mine} / 对方 ${plugin.theirs}`)
    }
    for (const item of comparison.environment) {
      lines.push(`  环境不同：${item.label} 本机 ${item.mine || '—'} / 对方 ${item.theirs || '—'}`)
    }
  }
  return lines.join('\n')
}

/** Tool parameters. Plain JSON Schema: the Host validates the supported subset. */
export const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['catalogue', 'fleet', 'publish', 'sync', 'probe', 'open'],
      description: 'catalogue lists shared workspaces; fleet compares terminals; publish refreshes this terminal snapshot; sync runs selected workspaces; probe tests the WebDAV connection; open resumes one session id so the UI lists it.',
    },
    workspaces: {
      type: 'array',
      items: { type: 'string' },
      description: 'Workspace ids for action "sync". Omit to use the saved selections.',
    },
    mode: {
      type: 'string',
      enum: ['push', 'pull', 'two-way'],
      description: 'Override the saved direction for this call.',
    },
    dryRun: {
      type: 'boolean',
      description: 'Force a preview even for action "sync".',
    },
    session: {
      type: 'string',
      description: 'Session id for action "open".',
    },
  },
  required: ['action'],
}

/** Tool result shape. */
export const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    text: { type: 'string' },
    configured: { type: 'boolean' },
    workspaces: { type: 'integer' },
    terminals: { type: 'integer' },
    uploaded: { type: 'integer' },
    downloaded: { type: 'integer' },
    sessionsImported: { type: 'integer' },
    conflicts: { type: 'integer' },
    dryRun: { type: 'boolean' },
    errors: { type: 'array', items: { type: 'string' } },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'action', 'text', 'configured', 'workspaces', 'terminals',
    'uploaded', 'downloaded', 'sessionsImported', 'conflicts', 'dryRun', 'errors', 'warnings'],
}

/** Reject argument shapes the model got wrong, before any filesystem work starts. */
function validateArgs(args) {
  const source = args ?? {}
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('workspace_roam 需要一个对象参数')
  }
  if (!['catalogue', 'fleet', 'publish', 'sync', 'probe', 'open'].includes(source.action)) {
    throw new Error('workspace_roam action 必须是 catalogue、fleet、publish、sync、probe 或 open')
  }
  if (source.session !== undefined && (typeof source.session !== 'string' || source.session.trim() === '')) {
    throw new Error('session 必须是会话 id')
  }
  if (source.workspaces !== undefined && !Array.isArray(source.workspaces)) {
    throw new Error('workspaces 必须是工作区 id 的数组')
  }
  if (source.mode !== undefined && !['push', 'pull', 'two-way'].includes(source.mode)) {
    throw new Error('mode 必须是 push、pull 或 two-way')
  }
}

/** Base path of the endpoints the panel calls. */
const API_PREFIX = '/api/dsh-roam'

/** Answer with JSON and no caching. */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** Read a JSON body, tolerating an empty one. */
async function readJson(request) {
  try {
    return await request.json()
  } catch {
    return null
  }
}

/** Config keys the settings page may write. */
const EDITABLE = ['url', 'username', 'password', 'remoteDir', 'machineName', 'workspaceRoot',
  'maxFileMB', 'maxTotalMB', 'maxSessionMB', 'dryRun']

/** Validate and coerce a settings patch. */
function pickSettings(source) {
  if (source === undefined) return undefined
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('settings 必须是对象')
  }
  const patch = {}
  for (const key of EDITABLE) {
    if (source[key] === undefined) continue
    if (key === 'dryRun') {
      patch[key] = source[key] === true
      continue
    }
    if (key === 'password' && String(source[key] ?? '').trim() === '') continue
    if (key === 'maxFileMB' || key === 'maxTotalMB' || key === 'maxSessionMB') {
      const value = Number(source[key])
      if (!Number.isFinite(value) || value <= 0) throw new Error(`${key} 必须是正数`)
      patch[key] = value
      continue
    }
    patch[key] = String(source[key] ?? '').trim()
  }
  if (patch.workspaceRoot !== undefined && patch.workspaceRoot.trim() !== '') {
    const root = expandPath(patch.workspaceRoot)
    if (!/^(?:\/|[A-Za-z]:[\\/])/.test(root)) throw new Error('本地工作区根目录必须是绝对路径或 ~ 开头')
    patch.workspaceRoot = root
  }
  if (patch.machineName !== undefined && patch.machineName.trim() !== '') {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(patch.machineName.trim())) {
      throw new Error('设备名称只能用英文字母、数字、点、下划线、短横线，且需以字母或数字开头')
    }
    patch.machineName = patch.machineName.trim()
  }
  return patch
}

/** Validate a selection patch and merge it into the state. */
function applySelections(state, source) {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('selections 必须是对象')
  }
  const count = Object.keys(source).length
  if (count > 2000) throw new Error('一次最多保存 2000 个工作区选择')
  for (const [id, value] of Object.entries(source)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) throw new Error(`工作区 id 不合法：${id}`)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`工作区 ${id} 的选择必须是对象`)
    }
    if (value.mode !== undefined && !MODES.includes(value.mode)) {
      throw new Error(`工作区 ${id} 的方向必须是 off、push、pull 或 two-way`)
    }
    if (value.files !== undefined && typeof value.files !== 'boolean') {
      throw new Error(`工作区 ${id} 的 files 必须是布尔值`)
    }
    if (value.sessions !== undefined && typeof value.sessions !== 'boolean') {
      throw new Error(`工作区 ${id} 的 sessions 必须是布尔值`)
    }
    state.selections[id] = normalizeSelection({ ...state.selections[id], ...value })
  }
}

/** Register the roaming tool against the live Config. */
export function apply(ctx, config) {
  const settings = ctx.get('settings')
  if (settings !== undefined) {
    ctx.effect(() => {
      try {
        return settings.configure({ auto: true })
      } catch {
        return () => {}
      }
    })
  }

  const env = environment()

  ctx.tools.register({
    name: 'workspace_roam',
    description: 'Share and roam DeepSeek Harness workspaces across terminals through WebDAV. '
      + 'action "catalogue" lists the shared workspaces, "fleet" compares this terminal with other terminals '
      + '(plugins, runtime, skills), "publish" refreshes this terminal snapshot, "probe" tests the connection, '
      + 'and "sync" uploads/downloads/reconciles the selected workspaces and imports their session history. '
      + 'Nothing runs until a WebDAV URL is configured and a workspace direction is saved.',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      validateArgs(args)
      const live = readConfig(config)
      const state = await loadState(env)
      const client = makeClient(live)
      const base = {
        ok: true,
        action: args.action,
        text: '',
        configured: client !== null,
        workspaces: 0,
        terminals: 0,
        uploaded: 0,
        downloaded: 0,
        sessionsImported: 0,
        conflicts: 0,
        dryRun: args.dryRun === true,
        errors: [],
        warnings: [],
      }
      try {
        if (args.action === 'probe') {
          if (client === null) throw new Error('尚未配置 WebDAV 地址。')
          base.text = await client.probe()
          return base
        }
        if (args.action === 'open') {
          const sessionId = String(args.session ?? '').trim()
          if (sessionId === '') throw new Error('open 需要一个会话 id。')
          const controller = ctx.get('sessionController')
          if (controller === undefined || typeof controller.resolveAgent !== 'function') {
            throw new Error('当前运行环境没有会话控制器，无法打开会话。')
          }
          const result = await controller.resolveAgent(sessionId)
          if (result?.error !== undefined) {
            throw new Error(`打开会话失败：${result.error.message ?? result.error.code ?? 'unknown'}`)
          }
          base.text = `会话已打开：${sessionId}`
          return base
        }
        if (client === null) throw new Error('尚未配置 WebDAV 地址。')
        if (args.action === 'catalogue') {
          const catalogue = await readWorkspaceCatalogue(ctx, live, state, client, { fresh: args.dryRun === true })
          base.text = renderCatalogue(catalogue)
          base.workspaces = catalogue.workspaces.length
          base.warnings = []
          return base
        }
        if (args.action === 'fleet') {
          const fleet = await readFleet(ctx, live, state, client, { fresh: args.dryRun === true })
          base.text = renderFleet(fleet)
          base.terminals = fleet.terminals.length
          return base
        }
        if (args.action === 'publish') {
          const report = await publishTerminal(ctx, live, state, client, { dryRun: args.dryRun === true })
          if (args.dryRun !== true) await saveState(env, state)
          base.text = report.published
            ? `终端信息已发布：${report.machineName}（${report.pluginCount} 个插件，${report.workspaceCount} 个工作区）`
            : (report.warnings.join('\n') || '未发布。')
          base.warnings = report.warnings
          base.dryRun = report.dryRun
          return base
        }
        if (args.action === 'sync') {
          const report = await run(ctx, live, state, client, {
            ids: Array.isArray(args.workspaces) ? args.workspaces : [],
            dryRun: args.dryRun === true || live.dryRun,
            mode: args.mode,
            fresh: args.dryRun === true,
          })
          if (report.dryRun !== true) await saveState(env, state)
          return {
            ...base,
            ok: report.ok,
            text: renderReport(report),
            workspaces: report.totals.workspaces,
            uploaded: report.totals.uploaded,
            downloaded: report.totals.downloaded,
            sessionsImported: report.totals.sessionsImported,
            conflicts: report.totals.conflicts,
            dryRun: report.dryRun,
            errors: report.errors,
            warnings: report.warnings,
          }
        }
        throw new Error(`未知 action：${args.action}`)
      } catch (error) {
        base.ok = false
        base.errors = [String(error?.message ?? error)]
        base.text = `失败：${base.errors[0]}`
        return base
      }
    },
  })

  registerRoutes(ctx, config, env)
}

/**
 * Serve the endpoints the panel calls.
 * @param ctx - Host context.
 * @param config - the volatile Config value.
 * @param env - resolved local paths.
 */
function registerRoutes(ctx, config, env) {
  const connection = ctx.connection
  if (typeof connection?.fetch?.register !== 'function') {
    throw new Error('dsh-roam 需要 connection.fetch.register 才能提供面板接口')
  }

  /** Load a client and state for one request. */
  const context = async () => {
    const live = readConfig(config)
    const state = await loadState(env)
    return { live, state, client: makeClient(live) }
  }

  const routes = [
    {
      path: `${API_PREFIX}/overview`,
      methods: ['GET', 'HEAD'],
      fetch: async () => {
        try {
          const { live, state } = await context()
          const catalogue = await readWorkspaceCatalogue(ctx, live, state, null, {})
          return json({
            ok: true,
            configured: live.url !== '',
            connection: {
              url: live.url,
              username: live.username,
              hasPassword: live.password !== '',
              remoteDir: rootOf(live),
              machineName: machineName(live),
              workspaceRoot: catalogue.connection.workspaceRoot,
            },
            terminalId: state.terminalId,
            firstSeenAt: state.firstSeenAt,
            lastPublishAt: state.lastPublishAt,
            lastSyncAt: state.lastSyncAt,
            local: catalogue.localOnly,
            selections: state.selections,
            stateFile: env.stateFile,
            defaults: {
              exclude: live.exclude,
              builtinExclude: DEFAULT_EXCLUDES,
              maxFileMB: live.maxFileMB,
              maxTotalMB: live.maxTotalMB,
              maxSessionMB: live.maxSessionMB,
            },
          })
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 500)
        }
      },
    },
    {
      path: `${API_PREFIX}/workspaces`,
      methods: ['GET', 'HEAD'],
      fetch: async request => {
        try {
          const { live, state, client } = await context()
          const params = new URL(request.url).searchParams
          const catalogue = await readWorkspaceCatalogue(ctx, live, state, client, {
            fresh: params.get('fresh') === '1',
          })
          return json(catalogue)
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 500)
        }
      },
    },
    {
      path: `${API_PREFIX}/fleet`,
      methods: ['GET', 'HEAD'],
      fetch: async request => {
        try {
          const { live, state, client } = await context()
          const params = new URL(request.url).searchParams
          return json(await readFleet(ctx, live, state, client, { fresh: params.get('fresh') === '1' }))
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 500)
        }
      },
    },
    {
      path: `${API_PREFIX}/selections`,
      methods: ['POST'],
      fetch: async request => {
        const body = await readJson(request)
        if (body === null) return json({ ok: false, error: '请求体必须是 JSON' }, 400)
        try {
          const { state } = await context()
          applySelections(state, body.selections ?? {})
          await saveState(env, state)
          return json({ ok: true, selections: state.selections })
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 400)
        }
      },
    },
    {
      path: `${API_PREFIX}/sync`,
      methods: ['POST'],
      fetch: async request => {
        const body = (await readJson(request)) ?? {}
        try {
          const { live, state, client } = await context()
          if (client === null) throw new Error('尚未配置 WebDAV 地址。')
          const report = await run(ctx, live, state, client, {
            ids: Array.isArray(body.ids) ? body.ids : [],
            dryRun: body.dryRun === true,
            mode: typeof body.mode === 'string' ? body.mode : undefined,
            fresh: body.fresh === true,
          })
          if (report.dryRun !== true) await saveState(env, state)
          return json({
            ok: report.ok,
            report,
            text: renderReport(report),
            error: report.ok ? '' : report.errors.join('\n'),
          }, report.ok ? 200 : 400)
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 400)
        }
      },
    },
    {
      path: `${API_PREFIX}/publish`,
      methods: ['POST'],
      fetch: async () => {
        try {
          const { live, state, client } = await context()
          if (client === null) throw new Error('尚未配置 WebDAV 地址。')
          const report = await publishTerminal(ctx, live, state, client, {})
          await saveState(env, state)
          invalidateRemoteCache()
          return json({
            ok: true,
            report,
            text: `终端信息已发布：${report.machineName}（${report.pluginCount} 个插件，${report.workspaceCount} 个工作区）`,
          })
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 400)
        }
      },
    },
    {
      path: `${API_PREFIX}/probe`,
      methods: ['POST'],
      fetch: async request => {
        try {
          const body = (await readJson(request)) ?? {}
          const live = readConfig(config)
          const typedPassword = String(body.password ?? '').trim()
          const draft = {
            url: String(body.url ?? live.url).trim(),
            username: String(body.username ?? live.username).trim(),
            password: typedPassword === '' ? live.password : typedPassword,
          }
          if (draft.url === '') throw new Error('请先填写 WebDAV 地址。')
          const client = new WebdavClient(draft)
          const text = await client.probe()
          return json({ ok: true, text, insecure: client.insecure })
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 400)
        }
      },
    },
    {
      path: `${API_PREFIX}/settings`,
      methods: ['POST'],
      fetch: async request => {
        const body = await readJson(request)
        if (body === null) return json({ ok: false, error: '请求体必须是 JSON' }, 400)
        try {
          const patch = pickSettings(body.settings ?? {})
          const exclusions = body.exclude
          if (exclusions !== undefined) {
            if (!Array.isArray(exclusions)) throw new Error('exclude 必须是字符串数组')
            if (exclusions.length > 200) throw new Error('最多 200 条忽略规则')
            for (const entry of exclusions) {
              if (typeof entry !== 'string') throw new Error('每条忽略规则都必须是非空字符串')
            }
            patch.exclude = exclusions.map(entry => entry.trim()).filter(entry => entry !== '')
          }
          const entry = ctx.fiber?.entry
          const editor = ctx.get('configEditor')
          if (entry === undefined || editor === undefined) {
            throw new Error('当前 profile 无法保存配置')
          }
          await editor.edit(entry, current => ({ ...current, ...patch }))
          return json({ ok: true })
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 400)
        }
      },
    },
    {
      path: `${API_PREFIX}/unlink`,
      methods: ['POST'],
      fetch: async request => {
        const body = await readJson(request)
        if (body === null) return json({ ok: false, error: '请求体必须是 JSON' }, 400)
        try {
          const { state } = await context()
          const remoteId = String(body.id ?? '')
          const localId = String(body.localId ?? '')
          let removedRegistration = false
          const link = localId !== ''
            ? state.links[localId]
            : Object.values(state.links).find(value => value?.remoteId === remoteId)
          if (remoteId !== '') delete state.selections[remoteId]
          if (link !== undefined) {
            delete state.links[link.localId]
            if (link.createdByRoam === true && localId !== '') {
              const registry = ctx.get('workspaceRegistry')
              if (registry !== undefined) {
                try {
                  removedRegistration = await registry.delete(localId)
                } catch {
                  removedRegistration = false
                }
              }
            }
          }
          await saveState(env, state)
          return json({ ok: true, removedRegistration })
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 400)
        }
      },
    },
  ]

  ctx.effect(() => {
    const disposers = []
    for (const route of routes) {
      try {
        disposers.push(connection.fetch.register({
          path: route.path,
          methods: route.methods,
          requestBody: 'buffered',
          fetch: route.fetch,
        }))
      } catch {
        // The tool still reports the failure; one bad route must not kill the rest.
      }
    }
    return async () => {
      await Promise.all(disposers.map(async dispose => {
        try {
          await dispose()
        } catch {
          // Already gone is fine during teardown.
        }
      }))
    }
  })
}
