/**
 * Workspace file collection: a bounded, exclude-aware walk that records a
 * sha256 per file, plus the small write helper used when pulling.
 *
 * @module @local/dsh-roam/lib/files
 */
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'

import { safeRelativePath } from './paths.js'

/** Directory and file names never worth moving through a WebDAV account. */
export const DEFAULT_EXCLUDES = [
  '.git/',
  '.hg/',
  '.svn/',
  'node_modules/',
  '.pnpm-store/',
  '.yarn/',
  'dist/',
  'build/',
  'out/',
  '.next/',
  '.nuxt/',
  '.output/',
  '.cache/',
  '.turbo/',
  '.parcel-cache/',
  'target/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.pytest_cache/',
  '.mypy_cache/',
  '.ruff_cache/',
  '.DS_Store',
  'Thumbs.db',
  '.roam/',
  '*.roam-conflict-*',
]

/** Translate one glob-like pattern into a regular expression fragment. */
function globFragment(pattern) {
  let out = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        out += '.*'
        index += 1
      } else {
        out += '[^/]*'
      }
    } else if (char === '?') {
      out += '[^/]'
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return out
}

/**
 * Build a matcher for the configured exclude patterns.
 *
 * A pattern ending in `/` matches a directory segment anywhere below the root;
 * a pattern containing `/` matches a root-relative path; anything else matches
 * one segment at any depth.
 * @param patterns - user and default patterns.
 * @returns `(relativePath, isDirectory) => boolean`.
 */
export function makeMatcher(patterns) {
  const rules = []
  for (const raw of patterns ?? []) {
    const pattern = String(raw ?? '').trim().replace(/^\/+/, '')
    if (pattern === '') continue
    const directoryOnly = pattern.endsWith('/')
    const body = directoryOnly ? pattern.replace(/\/+$/, '') : pattern
    if (body === '') continue
    if (body.includes('/')) {
      rules.push({
        directoryOnly,
        regex: new RegExp(`^${globFragment(body)}${directoryOnly ? '(?:/|$)' : '$'}`),
      })
    } else {
      rules.push({
        directoryOnly,
        regex: new RegExp(`(?:^|/)${globFragment(body)}${directoryOnly ? '(?:/|$)' : '$'}`),
      })
    }
  }
  return (relativePath, isDirectory = false) => {
    const path = String(relativePath).replace(/\\/g, '/')
    return rules.some(rule => (isDirectory || !rule.directoryOnly) && rule.regex.test(path))
  }
}

async function digestOfFile(file, maxBytes) {
  const info = await lstat(file)
  if (!info.isFile()) return null
  if (info.size > maxBytes) return { oversized: true, size: info.size }
  const bytes = await readFile(file)
  return {
    oversized: false,
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

/**
 * Collect the files of one workspace directory.
 *
 * Bounded in three ways so a mistaken root cannot upload a disk: a per-file
 * size cap, a total byte cap, and a file-count cap. Exceeding a cap stops the
 * walk and reports what was skipped instead of failing the whole sync.
 * @param root - absolute workspace directory.
 * @param options - caps and excludes.
 * @returns `{ entries, skipped, totalBytes, truncated }`.
 */
export async function collectFiles(root, options = {}) {
  const exclude = makeMatcher([...DEFAULT_EXCLUDES, ...(options.exclude ?? [])])
  const maxFileBytes = Math.max(1, Number(options.maxFileMB ?? 64)) * 1024 * 1024
  const maxTotalBytes = Math.max(1, Number(options.maxTotalMB ?? 512)) * 1024 * 1024
  const maxFiles = Math.max(1, Number(options.maxFiles ?? 4000))
  const entries = []
  const skipped = []
  let totalBytes = 0
  let truncated = false

  async function walk(directory) {
    if (truncated) return
    let children = []
    try {
      children = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    children.sort((left, right) => left.name.localeCompare(right.name))
    for (const child of children) {
      if (truncated) return
      const abs = join(directory, child.name)
      const rel = relative(root, abs).split(sep).join('/')
      if (child.isSymbolicLink()) {
        skipped.push({ path: rel, reason: '符号链接' })
        continue
      }
      if (child.isDirectory()) {
        if (exclude(rel, true)) continue
        await walk(abs)
        continue
      }
      if (!child.isFile()) continue
      if (exclude(rel, false)) continue
      if (entries.length >= maxFiles) {
        skipped.push({ path: rel, reason: `超过 ${maxFiles} 个文件上限` })
        truncated = true
        return
      }
      let digest
      try {
        digest = await digestOfFile(abs, maxFileBytes)
      } catch {
        skipped.push({ path: rel, reason: '无法读取' })
        continue
      }
      if (digest === null) continue
      if (digest.oversized) {
        skipped.push({ path: rel, reason: `超过单文件 ${options.maxFileMB ?? 64} MB 上限` })
        continue
      }
      if (totalBytes + digest.size > maxTotalBytes) {
        skipped.push({ path: rel, reason: `超过总计 ${options.maxTotalMB ?? 512} MB 上限` })
        truncated = true
        return
      }
      totalBytes += digest.size
      entries.push({ path: rel, abs, size: digest.size, sha256: digest.sha256 })
    }
  }

  await walk(root)
  return { entries, skipped, totalBytes, truncated }
}

/** Make a directory and its parents. */
export async function ensureDirectory(path) {
  await mkdir(path, { recursive: true })
}

/**
 * Write one downloaded file below a root, refusing escapes and symlinks.
 * @param root - absolute destination root.
 * @param relativePath - remote-relative file path.
 * @param bytes - file content.
 * @returns the absolute path written.
 */
export async function writeFileBelow(root, relativePath, bytes) {
  const safe = safeRelativePath(relativePath)
  if (safe === null) throw new Error(`远端路径不合法：${relativePath}`)
  const abs = join(root, ...safe.split('/'))
  const info = await lstat(abs).catch(() => null)
  if (info !== null && info.isSymbolicLink()) throw new Error(`拒绝写入符号链接：${abs}`)
  await mkdir(dirname(abs), { recursive: true })
  await writeFile(abs, bytes)
  return abs
}

/** Read one local file as bytes below a root, refusing escapes. */
export async function readFileBelow(root, relativePath) {
  const safe = safeRelativePath(relativePath)
  if (safe === null) throw new Error(`本地路径不合法：${relativePath}`)
  return await readFile(join(root, ...safe.split('/')))
}
