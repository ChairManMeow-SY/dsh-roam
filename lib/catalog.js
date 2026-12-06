/**
 * Read the remote roaming catalogue: terminal snapshots and shared workspace
 * manifests. Listings are cached briefly because a panel repaint should not
 * re-enumerate a WebDAV tree.
 *
 * @module @local/dsh-roam/lib/catalog
 */
import { remoteJoin } from './paths.js'

/** How long a remote listing may be reused. */
const TTL_MS = 15000

const cache = new Map()

/** Drop every cached listing, so the next read goes to the server. */
export function invalidateRemoteCache() {
  cache.clear()
}

/** The configured remote root, relative to the WebDAV base. */
export function rosterRoot(config) {
  const raw = String(config?.remoteDir ?? 'dsh-roam').trim().replace(/^\/+|\/+$/g, '')
  return raw === '' ? 'dsh-roam' : raw
}

async function cached(origin, path, fresh, load) {
  const key = `${origin}|${path}`
  if (!fresh) {
    const hit = cache.get(key)
    if (hit !== undefined && Date.now() - hit.at < TTL_MS) return hit.value
  }
  const value = await load()
  cache.set(key, { at: Date.now(), value })
  return value
}

/** Run `worker` over `items` with a small concurrency window. */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const run = async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

/** Read every terminal snapshot under `<root>/terminals`. */
export async function listTerminals(client, root, { fresh = false } = {}) {
  const path = remoteJoin(root, 'terminals')
  return await cached(client.origin, path, fresh, async () => {
    const children = await client.list(path)
    const files = children.filter(child => !child.directory && child.name.endsWith('.json'))
    const rows = await mapLimit(files, 6, async child => {
      try {
        const snapshot = await client.getJson(remoteJoin(path, child.name))
        if (snapshot === null || typeof snapshot !== 'object') return null
        return snapshot
      } catch {
        return null
      }
    })
    return rows.filter(row => row !== null)
  })
}

/** Read every workspace manifest under `<root>/workspaces`. */
export async function listWorkspaces(client, root, { fresh = false } = {}) {
  const path = remoteJoin(root, 'workspaces')
  return await cached(client.origin, path, fresh, async () => {
    const children = await client.list(path)
    const directories = children.filter(child => child.directory)
    const manifests = await mapLimit(directories, 6, async child => {
      try {
        const manifest = await client.getJson(remoteJoin(path, child.name, 'manifest.json'))
        if (manifest === null || typeof manifest !== 'object' || typeof manifest.id !== 'string') return null
        return { ...manifest, remoteFolder: child.name }
      } catch {
        return null
      }
    })
    return manifests
      .filter(manifest => manifest !== null)
      .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
  })
}

/** Read one workspace manifest directly, bypassing the cache. */
export async function readWorkspaceManifest(client, root, id) {
  const manifest = await client.getJson(remoteJoin(root, 'workspaces', id, 'manifest.json'))
  if (manifest === null || typeof manifest !== 'object' || typeof manifest.id !== 'string') {
    return null
  }
  return { ...manifest, remoteFolder: id }
}

/** Read one terminal snapshot directly. */
export async function readTerminal(client, root, terminalId) {
  return await client.getJson(remoteJoin(root, 'terminals', `${terminalId}.json`))
}
