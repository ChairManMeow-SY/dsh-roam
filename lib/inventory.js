/**
 * Describe one terminal: identity, runtime, installed plugins, skills, and
 * workspace inventory. The snapshot is what other terminals read to answer
 * "what does this machine have that I do not?".
 *
 * @module @local/dsh-roam/lib/inventory
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { cpus, hostname, platform, release, totalmem, userInfo } from 'node:os'
import { join } from 'node:path'

import { environment, expandPath } from './paths.js'

/** Read a package.json without failing on absence. */
async function readPackage(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** Installed plugin rows from the profile manifest, with resolved versions. */
async function readPlugins(profileDir) {
  const manifest = await readPackage(join(profileDir, 'package.json'))
  const dependencies = manifest?.dependencies ?? {}
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const plugins = []
  const seen = new Set()
  for (const [name, range] of Object.entries(dependencies)) {
    seen.add(name)
    const installed = await readPackage(join(profileDir, 'node_modules', name, 'package.json'))
    plugins.push({
      name,
      version: typeof installed?.version === 'string' ? installed.version : String(range),
      kind: bundles.includes(name) ? 'bundle' : 'dependency',
    })
  }
  for (const name of bundles) {
    if (seen.has(name)) continue
    plugins.push({ name, version: '', kind: 'bundle' })
  }
  plugins.sort((left, right) => left.name.localeCompare(right.name))
  return { plugins, bundles }
}

/** User skill directory names, best-effort. */
async function readSkills(env) {
  const roots = [join(env.agentsHome, 'skills'), join(env.home, 'skills')]
  const names = new Set()
  for (const root of roots) {
    let entries = []
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) names.add(entry.name)
    }
  }
  return [...names].sort()
}

/** Plain workspace rows from the live registry, with a disk fallback. */
export async function localWorkspaceRows(ctx) {
  const registry = ctx.get('workspaceRegistry')
  if (registry !== undefined && typeof registry.list === 'function') {
    try {
      return registry.list().map(workspace => ({
        id: workspace.id,
        title: workspace.title,
        path: workspace.path,
        sessionIds: [...workspace.sessionIds],
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
      }))
    } catch {
      // Fall through to the durable table.
    }
  }
  const env = environment()
  const table = await readJson(join(env.home, 'storages', 'workspace.json'))
  const workspaces = table?.tables?.workspaces
  if (workspaces === null || typeof workspaces !== 'object') return []
  return Object.entries(workspaces).map(([id, row]) => ({
    id,
    title: String(row?.title ?? ''),
    path: String(row?.path ?? ''),
    sessionIds: Array.isArray(row?.sessionIds) ? row.sessionIds : [],
    createdAt: row?.createdAt,
    updatedAt: row?.updatedAt,
  }))
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** Whether a directory exists. */
async function directoryExists(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Build this terminal's inventory snapshot.
 * @param ctx - Host context, used for the live workspace registry.
 * @param options - configured machine name and workspace root.
 */
export async function buildInventory(ctx, options = {}) {
  const env = environment()
  const { plugins, bundles } = await readPlugins(env.profileDir)
  const workspaces = await localWorkspaceRows(ctx)
  const workspaceRoot = expandPath(options.workspaceRoot ?? '')
  const skills = await readSkills(env)
  let user = ''
  try {
    user = userInfo().username
  } catch {
    user = ''
  }
  const memory = totalmem()
  return {
    version: 1,
    terminalId: String(options.terminalId ?? ''),
    machineName: String(options.machineName ?? ''),
    publishedAt: new Date().toISOString(),
    identity: {
      user,
      hostname: hostname(),
      home: env.home,
    },
    os: {
      platform: platform(),
      release: release(),
      arch: process.arch,
      hostname: hostname(),
      cpuCount: cpus().length,
      memoryBytes: memory,
    },
    runtime: {
      node: process.versions.node,
      electron: process.versions.electron ?? '',
      dsh: process.env.DSH_VERSION?.trim() ?? '',
      profile: env.profileName,
      profileDir: env.profileDir,
      shell: process.env.SHELL ?? process.env.ComSpec ?? '',
      locale: process.env.LANG ?? '',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? '',
      workspaceRoot,
      workspaceRootExists: workspaceRoot === '' ? false : await directoryExists(workspaceRoot),
    },
    plugins,
    bundles,
    skills,
    workspaces: workspaces.map(workspace => ({
      id: workspace.id,
      title: workspace.title,
      pathHint: workspace.path,
      sessions: workspace.sessionIds.length,
      updatedAt: workspace.updatedAt ?? '',
    })),
    capabilities: ['workspace-catalogue', 'workspace-files', 'session-history', 'two-way'],
  }
}

/** Difference report between two plugin lists. */
function comparePlugins(mine, theirs) {
  const mineByName = new Map((mine ?? []).map(plugin => [plugin.name, plugin.version]))
  const theirsByName = new Map((theirs ?? []).map(plugin => [plugin.name, plugin.version]))
  const missingHere = []
  const missingThere = []
  const different = []
  for (const [name, version] of theirsByName) {
    if (!mineByName.has(name)) missingHere.push({ name, version })
    else if (mineByName.get(name) !== version) {
      different.push({ name, mine: mineByName.get(name), theirs: version })
    }
  }
  for (const [name, version] of mineByName) {
    if (!theirsByName.has(name)) missingThere.push({ name, version })
  }
  return {
    missingHere: missingHere.sort((a, b) => a.name.localeCompare(b.name)),
    missingThere: missingThere.sort((a, b) => a.name.localeCompare(b.name)),
    different: different.sort((a, b) => a.name.localeCompare(b.name)),
  }
}

/** Environment fields worth comparing between terminals. */
const ENVIRONMENT_FIELDS = [
  ['os.platform', '系统'],
  ['os.arch', '架构'],
  ['runtime.node', 'Node'],
  ['runtime.dsh', 'DSH'],
  ['runtime.profile', 'Profile'],
  ['runtime.shell', 'Shell'],
  ['runtime.timeZone', '时区'],
]

function fieldValue(inventory, path) {
  return path.split('.').reduce((value, key) => (value == null ? undefined : value[key]), inventory)
}

/** Compare one remote terminal against this one. */
export function compareInventory(mine, theirs) {
  const pluginDiff = comparePlugins(mine.plugins, theirs?.plugins)
  const environment = []
  for (const [path, label] of ENVIRONMENT_FIELDS) {
    const left = String(fieldValue(mine, path) ?? '')
    const right = String(fieldValue(theirs, path) ?? '')
    if (left !== right) environment.push({ label, mine: left, theirs: right })
  }
  const skillsMine = new Set(mine.skills ?? [])
  const skillsTheirs = new Set(theirs?.skills ?? [])
  return {
    plugins: pluginDiff,
    environment,
    skills: {
      missingHere: [...skillsTheirs].filter(name => !skillsMine.has(name)).sort(),
      missingThere: [...skillsMine].filter(name => !skillsTheirs.has(name)).sort(),
    },
    workspaceCount: {
      mine: (mine.workspaces ?? []).length,
      theirs: (theirs?.workspaces ?? []).length,
    },
    same: pluginDiff.missingHere.length === 0
      && pluginDiff.missingThere.length === 0
      && pluginDiff.different.length === 0
      && environment.length === 0,
  }
}

/** Keep only fields a remote terminal page needs, with no local-only secrets. */
export function inventorySummary(inventory) {
  if (inventory == null) return null
  return {
    terminalId: inventory.terminalId,
    machineName: inventory.machineName,
    publishedAt: inventory.publishedAt,
    user: inventory.identity?.user ?? '',
    hostname: inventory.identity?.hostname ?? '',
    platform: inventory.os?.platform ?? '',
    release: inventory.os?.release ?? '',
    arch: inventory.os?.arch ?? '',
    node: inventory.runtime?.node ?? '',
    dsh: inventory.runtime?.dsh ?? '',
    profile: inventory.runtime?.profile ?? '',
    timeZone: inventory.runtime?.timeZone ?? '',
    pluginCount: Array.isArray(inventory.plugins) ? inventory.plugins.length : 0,
    skillCount: Array.isArray(inventory.skills) ? inventory.skills.length : 0,
    workspaceCount: Array.isArray(inventory.workspaces) ? inventory.workspaces.length : 0,
  }
}
