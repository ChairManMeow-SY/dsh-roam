/**
 * Local verification for the roaming engine. Starts a throwaway WebDAV server,
 * creates two isolated DSH homes, and exercises push, catalogue, fleet, pull,
 * two-way, conflict protection, and the session bundle codec.
 *
 * Run with: node test/engine-test.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  publishTerminal,
  readFleet,
  readWorkspaceCatalogue,
  run,
} from '../lib/engine.js'
import { environment, loadState, saveState } from '../lib/paths.js'
import { exportSessions, importSessions } from '../lib/sessions.js'
import { WebdavClient } from '../lib/webdav.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const tmp = await mkdirTemp()
const davRoot = join(tmp, 'dav')
await mkdir(davRoot, { recursive: true })

const child = spawn(process.execPath, [join(here, 'webdav-server.mjs'), davRoot, '0'], {
  stdio: ['ignore', 'pipe', 'inherit'],
})
const info = await new Promise((resolve, reject) => {
  let buffer = ''
  const timer = setTimeout(() => reject(new Error('WebDAV server did not start')), 10000)
  child.stdout.on('data', chunk => {
    buffer += chunk.toString()
    const line = buffer.split('\n')[0]
    if (line.trim() === '') return
    try {
      const parsed = JSON.parse(line)
      clearTimeout(timer)
      resolve(parsed)
    } catch {
      // Keep buffering.
    }
  })
  child.on('exit', code => reject(new Error(`WebDAV server exited ${code}`)))
})

const origin = `http://127.0.0.1:${info.port}`
const base = `${origin}/dav`
const auth = `Basic ${Buffer.from(`${info.user}:${info.password}`).toString('base64')}`
const client = new WebdavClient({
  url: base,
  username: info.user,
  password: info.password,
})

const config = {
  url: base,
  username: info.user,
  password: info.password,
  remoteDir: 'dsh-roam-test',
  machineName: 'test-a',
  workspaceRoot: join(tmp, 'root-b'),
  maxFileMB: 8,
  maxTotalMB: 64,
  maxSessionMB: 8,
  exclude: [],
  dryRun: false,
}
const ctx = { get: () => undefined }

async function fetchText(path) {
  const response = await fetch(`${base}/${path}`, { headers: { authorization: auth } })
  assert.equal(response.status, 200, `GET ${path} -> ${response.status}`)
  return await response.text()
}

async function fetchJson(path) {
  return JSON.parse(await fetchText(path))
}

async function putRemote(path, text) {
  const response = await fetch(`${base}/${path}`, {
    method: 'PUT',
    headers: { authorization: auth, 'content-type': 'application/octet-stream' },
    body: text,
  })
  assert.ok(response.ok, `PUT ${path} -> ${response.status}`)
}

async function setupHome(name, workspace) {
  const home = join(tmp, name)
  const profile = join(home, 'profiles', 'test')
  await mkdir(join(home, 'storages'), { recursive: true })
  await mkdir(join(profile, 'node_modules', 'fake-plugin'), { recursive: true })
  const workspaceTable = {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: workspace === undefined ? undefined : 'ws-test-1',
      workspaceIds: workspace === undefined ? [] : ['ws-test-1'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: {
      workspaces: workspace === undefined ? {} : {
        'ws-test-1': {
          path: workspace,
          title: 'Roam Test',
          sessionIds: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      },
    },
  }
  await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify(workspaceTable, null, 2))
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'test-profile',
    private: true,
    dependencies: { 'fake-plugin': '^1.0.0' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2))
  await writeFile(join(profile, 'node_modules', 'fake-plugin', 'package.json'), JSON.stringify({
    name: 'fake-plugin',
    version: '1.2.3',
  }, null, 2))
  return home
}

function useHome(home) {
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  process.env.DSH_PROFILE_DIR = join(home, 'profiles', 'test')
  process.env.DSH_AGENTS_HOME = join(home, 'agents')
}

let failed = false
try {
  // --- Phase A: one terminal publishes its workspace -----------------------
  const source = join(tmp, 'source')
  await mkdir(join(source, 'sub'), { recursive: true })
  await mkdir(join(source, 'node_modules'), { recursive: true })
  await mkdir(join(source, '.git'), { recursive: true })
  await writeFile(join(source, 'a.txt'), 'hello-a')
  await writeFile(join(source, 'sub', 'b.md'), '# b')
  await writeFile(join(source, 'node_modules', 'ignored.js'), 'ignore me')
  await writeFile(join(source, '.git', 'secret'), 'ignore me too')

  const homeA = await setupHome('home-a', source)
  useHome(homeA)
  const stateA = await loadState(environment())
  stateA.selections['ws-test-1'] = { mode: 'push', files: true, sessions: false }
  const reportA = await run(ctx, config, stateA, client, {})
  await saveState(environment(), stateA)
  assert.equal(reportA.ok, true, JSON.stringify(reportA.errors))
  assert.equal(reportA.totals.uploaded, 2, 'two non-excluded files upload')
  assert.equal(reportA.terminal.published, true)
  console.log('phase A: push ok, uploaded', reportA.totals.uploaded)

  const manifestA = await fetchJson('dsh-roam-test/workspaces/ws-test-1/manifest.json')
  assert.deepEqual(manifestA.files.entries.map(entry => entry.path).sort(), ['a.txt', 'sub/b.md'])
  assert.equal(manifestA.files.entries.some(entry => 'abs' in entry), false, 'no local abs leaked')
  assert.equal(manifestA.machineName ?? manifestA.origin.machineName, 'test-a')
  assert.equal(await fetchText('dsh-roam-test/workspaces/ws-test-1/files/a.txt'), 'hello-a')
  assert.equal(await fetchText('dsh-roam-test/workspaces/ws-test-1/files/sub/b.md'), '# b')

  const terminalA = await fetchJson(`dsh-roam-test/terminals/${stateA.terminalId}.json`)
  assert.equal(terminalA.machineName, 'test-a')
  assert.equal(terminalA.plugins.find(plugin => plugin.name === 'fake-plugin').version, '1.2.3')
  assert.equal(terminalA.workspaces.length, 1)

  const catalogueA = await readWorkspaceCatalogue(ctx, config, stateA, client, { fresh: true })
  assert.equal(catalogueA.workspaces.length, 1)
  assert.equal(catalogueA.workspaces[0].localState, 'linked')
  assert.equal(catalogueA.workspaces[0].files, 2)

  const fleetA = await readFleet(ctx, config, stateA, client, { fresh: true })
  assert.equal(fleetA.terminals.length, 0)

  // --- Phase B: a second terminal pulls the workspace ----------------------
  const homeB = await setupHome('home-b', undefined)
  const profileB = join(homeB, 'profiles', 'test')
  const manifestB = JSON.parse(await readFile(join(profileB, 'package.json'), 'utf8'))
  manifestB.dependencies['b-only'] = '^1.0.0'
  await writeFile(join(profileB, 'package.json'), JSON.stringify(manifestB, null, 2))
  useHome(homeB)
  const stateB = await loadState(environment())
  assert.notEqual(stateB.terminalId, stateA.terminalId)
  stateB.selections['ws-test-1'] = { mode: 'pull', files: true, sessions: false }
  const reportB = await run(ctx, config, stateB, client, {})
  await saveState(environment(), stateB)
  assert.equal(reportB.ok, true, JSON.stringify(reportB.errors))
  assert.equal(reportB.totals.downloaded, 2)
  assert.equal(await readFile(join(tmp, 'root-b', 'roam-test', 'a.txt'), 'utf8'), 'hello-a')
  assert.equal(await readFile(join(tmp, 'root-b', 'roam-test', 'sub', 'b.md'), 'utf8'), '# b')
  assert.equal(
    await readFile(join(tmp, 'root-b', 'roam-test', 'node_modules', 'ignored.js'), 'utf8').catch(() => 'missing'),
    'missing',
    'excluded directories never arrive',
  )
  console.log('phase B: pull ok, downloaded', reportB.totals.downloaded)

  const catalogueB = await readWorkspaceCatalogue(ctx, config, stateB, client, { fresh: true })
  assert.equal(catalogueB.workspaces[0].localState, 'linked')
  assert.equal(catalogueB.workspaces[0].localPath, join(tmp, 'root-b', 'roam-test'))

  const fleetB = await readFleet(ctx, config, stateB, client, { fresh: true })
  assert.equal(fleetB.terminals.length, 1)
  assert.equal(fleetB.terminals[0].machineName, 'test-a')
  assert.equal(fleetB.terminals[0].comparison.same, false)
  assert.deepEqual(
    fleetB.terminals[0].comparison.plugins.missingThere.map(plugin => plugin.name),
    ['b-only'],
  )

  // --- Phase C: two-way pushes a local edit --------------------------------
  useHome(homeA)
  const stateA2 = await loadState(environment())
  stateA2.selections['ws-test-1'] = { mode: 'two-way', files: true, sessions: false }
  await writeFile(join(source, 'a.txt'), 'hello-a2')
  const reportC = await run(ctx, config, stateA2, client, {})
  await saveState(environment(), stateA2)
  assert.equal(reportC.ok, true, JSON.stringify(reportC.errors))
  assert.equal(reportC.totals.uploaded, 1)
  assert.equal(await fetchText('dsh-roam-test/workspaces/ws-test-1/files/a.txt'), 'hello-a2')
  console.log('phase C: two-way uploaded local edit')

  // --- Phase D: safe pull downloads the remote change ----------------------
  useHome(homeB)
  const stateB2 = await loadState(environment())
  stateB2.selections['ws-test-1'] = { mode: 'pull', files: true, sessions: false }
  const reportD = await run(ctx, config, stateB2, client, {})
  await saveState(environment(), stateB2)
  assert.equal(reportD.ok, true, JSON.stringify(reportD.errors))
  assert.equal(reportD.totals.downloaded, 1)
  assert.equal(await readFile(join(tmp, 'root-b', 'roam-test', 'a.txt'), 'utf8'), 'hello-a2')
  console.log('phase D: safe pull updated local file')

  // --- Phase E: a divergent local file becomes a conflict copy -------------
  await writeFile(join(tmp, 'root-b', 'roam-test', 'a.txt'), 'local-edit')
  useHome(homeB)
  const stateB3 = await loadState(environment())
  stateB3.selections['ws-test-1'] = { mode: 'pull', files: true, sessions: false }
  const reportE = await run(ctx, config, stateB3, client, {})
  await saveState(environment(), stateB3)
  assert.equal(reportE.ok, true, JSON.stringify(reportE.errors))
  assert.equal(reportE.totals.conflicts, 1)
  assert.equal(await readFile(join(tmp, 'root-b', 'roam-test', 'a.txt'), 'utf8'), 'local-edit')
  const conflict = reportE.workspaces[0].warnings.find(line => line.includes('roam-conflict'))
  assert.ok(conflict, 'conflict copy is reported')
  console.log('phase E: conflict copy protected the local edit')

  // --- Phase F: session bundle codec ---------------------------------------
  const events = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const header = {
    type: 'session', version: 4, id: 'session-test-1', createdAt: 1,
    cwd: '/old/place', isSeeded: false,
  }
  let served = false
  const exporter = {
    async stat() { return { header } },
    async open() {
      return {
        header,
        async read() {
          if (served) return { events: [] }
          served = true
          return { events }
        },
        async close() {},
      }
    },
  }
  const exported = await exportSessions({ get: name => name === 'sessionPersistence' ? exporter : undefined }, ['session-test-1'], { maxSessionMB: 8 })
  assert.equal(exported.bundles.length, 1)
  assert.equal(exported.bundles[0].content.trim().split('\n').length, 3)
  assert.equal(JSON.parse(exported.bundles[0].content.split('\n')[0]).type, 'session')
  // A bundle uploaded by the previous build lacks the type marker; it must stay importable.
  const legacy = exported.bundles[0].content.replace('"type":"session",', '')
  assert.equal(JSON.parse(legacy.split('\n')[0]).type, undefined)

  let created = null
  let appended = null
  const importer = {
    async stat() { return undefined },
    async create(sessionHeader) {
      created = sessionHeader
      return {
        async append(batch) { appended = batch },
        async flush() {},
        async close() {},
      }
    },
  }
  const imported = await importSessions(
    { get: name => name === 'sessionPersistence' ? importer : undefined },
    { localPath: '/new/place', sessions: [{ id: 'session-test-1', text: exported.bundles[0].content }], maxSessionMB: 8 },
  )
  assert.equal(imported.imported.length, 1)
  assert.equal(created.cwd, '/new/place')
  assert.equal(created.type, undefined)
  assert.equal(appended.length, 2)
  console.log('phase F: session export/import codec ok')

  console.log('\nALL CHECKS PASSED')
} catch (error) {
  failed = true
  console.error('\nCHECK FAILED:', error)
  process.exitCode = 1
} finally {
  child.kill('SIGTERM')
  if (!failed) await rm(tmp, { recursive: true, force: true })
  else console.error('temporary tree kept at', tmp)
}

async function mkdirTemp() {
  const { mkdtemp } = await import('node:fs/promises')
  return await mkdtemp(join(tmpdir(), 'dsh-roam-test-'))
}
