/**
 * Local paths, small filesystem helpers, and the durable roaming state file.
 *
 * @module @local/dsh-roam/lib/paths
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

/** Resolve the directories this plugin reads and writes. */
export function environment() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const agentsHome = process.env.DSH_AGENTS_HOME?.trim() || join(homedir(), '.agents')
  const profileName = process.env.DSH_PROFILE?.trim() || 'desktop'
  const profileDir = process.env.DSH_PROFILE_DIR?.trim() || join(home, 'profiles', profileName)
  const roamingDir = join(home, 'roaming')
  return {
    home,
    agentsHome,
    profileName,
    profileDir,
    roamingDir,
    stateFile: join(roamingDir, 'state.json'),
  }
}

/** Expand a leading `~` and resolve a relative path against the home directory. */
export function expandPath(value, base = homedir()) {
  const text = String(value ?? '').trim()
  if (text === '') return ''
  if (text === '~') return homedir()
  if (text.startsWith('~/')) return join(homedir(), text.slice(2))
  return isAbsolute(text) ? text : join(base, text)
}

/** Make a value safe for one remote path segment or a local directory name. */
export function slugify(value, fallback = 'workspace') {
  const slug = String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return slug === '' ? fallback : slug
}

/** Timestamp suitable for a file name. */
export function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

/** A fresh terminal identity. */
export function newTerminalId() {
  return `term-${randomUUID()}`
}

/** Read JSON, treating absence or corruption as `null`. */
export async function readJsonFile(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** Write JSON atomically with owner-only permissions. */
export async function writeJsonFile(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

/** Reject a remote-relative path that could escape its collection. */
export function safeRelativePath(value) {
  const text = String(value ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (text === '') return ''
  const parts = text.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) return null
  if (/^[a-z]+:/i.test(text)) return null
  return parts.join('/')
}

/** Join remote path segments, filtering empties. */
export function remoteJoin(...parts) {
  return parts
    .flatMap(part => String(part ?? '').split('/'))
    .filter(part => part !== '')
    .join('/')
}

/** Keep the first `length` characters of an id for display. */
export function shortId(value, length = 8) {
  const text = String(value ?? '')
  return text.length <= length ? text : `${text.slice(0, length)}…`
}

/** Format a byte count for a human. */
export function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return `${size.toFixed(size >= 10 || index === 0 ? 0 : 1)} ${units[index]}`
}

/** A compact ISO timestamp, or empty for an invalid value. */
export function isoTime(value) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

/** Load the roaming state, creating a terminal identity on first use. */
export async function loadState(env) {
  const raw = await readJsonFile(env.stateFile)
  const state = raw !== null && typeof raw === 'object' ? raw : {}
  const selections = state.selections !== null && typeof state.selections === 'object' ? state.selections : {}
  const bases = state.bases !== null && typeof state.bases === 'object' ? state.bases : {}
  const links = state.links !== null && typeof state.links === 'object' ? state.links : {}
  const loaded = {
    version: 1,
    terminalId: typeof state.terminalId === 'string' && state.terminalId !== '' ? state.terminalId : newTerminalId(),
    firstSeenAt: isoTime(state.firstSeenAt) || new Date().toISOString(),
    selections,
    bases,
    links,
    lastPublishAt: isoTime(state.lastPublishAt),
    lastSyncAt: isoTime(state.lastSyncAt),
    created: raw === null,
  }
  if (loaded.created) {
    // Persist the first identity immediately: otherwise every read before the
    // first publish generates a different terminal id.
    try {
      await writeJsonFile(env.stateFile, {
        version: loaded.version,
        terminalId: loaded.terminalId,
        firstSeenAt: loaded.firstSeenAt,
        selections: {},
        bases: {},
        links: {},
      })
    } catch {
      // A read-only home must not make the panel unusable.
    }
  }
  return loaded
}

/** Save the roaming state, dropping the transient `created` marker. */
export async function saveState(env, state) {
  const { created: _created, ...durable } = state
  await writeJsonFile(env.stateFile, durable)
  return durable
}
