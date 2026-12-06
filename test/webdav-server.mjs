/**
 * A deliberately small WebDAV server for local verification of dsh-roam.
 * It supports exactly the methods the plugin uses: PROPFIND, MKCOL, PUT, GET.
 */
import { createServer } from 'node:http'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'

const [, , rootArg, portArg] = process.argv
const root = rootArg
const port = Number(portArg ?? 0)
const USER = 'roam'
const PASS = 'roam-pass'

const enc = value => String(value).split('/').map(part => encodeURIComponent(part)).join('/')

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function responseFor(relative, absolute, info, isDir) {
  const href = `/dav/${enc(relative)}${isDir ? '/' : ''}`
  return `<D:response><D:href>${href}</D:href><D:propstat><D:prop>`
    + (isDir ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>')
    + (isDir ? '' : `<D:getcontentlength>${info.size}</D:getcontentlength>`)
    + `<D:getlastmodified>${info.mtime.toUTCString()}</D:getlastmodified>`
    + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'
}

const server = createServer(async (request, response) => {
  const auth = request.headers.authorization ?? ''
  const expected = `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`
  if (auth !== expected) {
    response.writeHead(401, { 'www-authenticate': 'Basic realm="roam-test"' })
    response.end('unauthorized')
    return
  }
  const url = new URL(request.url, `http://127.0.0.1:${port}`)
  if (!url.pathname.startsWith('/dav')) {
    response.writeHead(404)
    response.end('not dav')
    return
  }
  const relative = decodeURIComponent(url.pathname.slice('/dav'.length)).replace(/^\/+/, '')
  const absolute = relative === '' ? root : join(root, ...relative.split('/').filter(Boolean))
  try {
    if (request.method === 'PROPFIND') {
      let info
      try {
        info = await stat(absolute)
      } catch {
        response.writeHead(404)
        response.end('missing')
        return
      }
      const depth = request.headers.depth ?? '0'
      const self = responseFor(relative, absolute, info, info.isDirectory())
      if (depth === '0' || !info.isDirectory()) {
        response.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' })
        response.end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${self}</D:multistatus>`)
        return
      }
      const children = []
      const { readdir } = await import('node:fs/promises')
      for (const child of await readdir(absolute, { withFileTypes: true })) {
        const childRelative = posix.join(relative, child.name)
        const childAbsolute = join(absolute, child.name)
        const childInfo = await stat(childAbsolute)
        children.push(responseFor(childRelative, childAbsolute, childInfo, child.isDirectory()))
      }
      response.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' })
      response.end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${self}${children.join('')}</D:multistatus>`)
      return
    }
    if (request.method === 'MKCOL') {
      try {
        await mkdir(absolute, { recursive: true })
        response.writeHead(201)
        response.end()
      } catch {
        response.writeHead(405)
        response.end()
      }
      return
    }
    if (request.method === 'PUT') {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(absolute, Buffer.concat(chunks))
      response.writeHead(201)
      response.end()
      return
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      try {
        const bytes = await readFile(absolute)
        response.writeHead(200, { 'content-length': String(bytes.length) })
        response.end(request.method === 'HEAD' ? undefined : bytes)
      } catch {
        response.writeHead(404)
        response.end('missing')
      }
      return
    }
    response.writeHead(405)
    response.end('unsupported')
  } catch (error) {
    response.writeHead(500)
    response.end(String(error?.stack ?? error))
  }
})

server.listen(port, '127.0.0.1', () => {
  const address = server.address()
  console.log(JSON.stringify({ port: address.port, root, user: USER, password: PASS }))
})

process.on('SIGTERM', () => server.close(() => process.exit(0)))
process.on('SIGINT', () => server.close(() => process.exit(0)))
