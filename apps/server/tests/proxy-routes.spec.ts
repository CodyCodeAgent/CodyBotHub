import { connect, createServer, type Socket } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SecretVault } from '../src/crypto.js'
import { HubStore } from '../src/db.js'
import { handleProxyRoute } from '../src/http/proxy-router.js'
import { ProxyGateway } from '../src/proxy-gateway.js'

const temporaryDirectories: string[] = []
afterEach(() => { for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

const vault = async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cody-proxy-test-'))
  temporaryDirectories.push(directory)
  return SecretVault.open(directory)
}

const reader = (socket: Socket) => {
  let buffer = Buffer.alloc(0)
  let wake: (() => void) | undefined
  socket.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); wake?.() })
  return async (length: number): Promise<Buffer> => {
    while (buffer.length < length) await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Socket test timed out')), 2000)
      wake = () => { clearTimeout(timer); wake = undefined; resolve() }
    })
    const result = buffer.subarray(0, length)
    buffer = buffer.subarray(length)
    return result
  }
}

const socksConnect = async (url: URL, host: string) => {
  const socket = connect(Number(url.port), '127.0.0.1')
  const read = reader(socket)
  await new Promise<void>(resolve => socket.once('connect', resolve))
  socket.write(Buffer.from([5, 1, 2]))
  expect([...await read(2)]).toEqual([5, 2])
  const username = Buffer.from(url.username), password = Buffer.from(url.password)
  socket.write(Buffer.concat([Buffer.from([1, username.length]), username, Buffer.from([password.length]), password]))
  expect([...await read(2)]).toEqual([1, 0])
  const domain = Buffer.from(host)
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, domain.length]), domain, Buffer.from([1, 187])]))
  const response = await read(10)
  return { socket, read, response }
}

describe('proxy routes', () => {
  it('never returns the upstream password from management APIs', async () => {
    const store = new HubStore(':memory:')
    const secret = await vault()
    const output: string[] = []
    const response = { setHeader: vi.fn(), end: vi.fn((value: string) => output.push(value)) }
    const audit = vi.fn()
    const body = { name: 'Gateway', domainPattern: 'cloud.example.com', proxyUrl: 'socks5h://proxy.example.com:1080', username: 'agent', password: 'private-secret', enabled: true }
    const request = { async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }
    try {
      expect(await handleProxyRoute({ request, response, url: new URL('http://localhost/api/proxy-routes'), method: 'POST', store, vault: secret, audit } as never)).toBe(true)
      expect(JSON.parse(output.pop()!)).toMatchObject({ hasPassword: true, username: 'agent' })
      expect(JSON.stringify(store.listProxyRoutes())).not.toContain(body.password)
      expect(JSON.stringify(audit.mock.calls)).not.toContain(body.password)
      await handleProxyRoute({ request: {}, response, url: new URL('http://localhost/api/proxy-routes'), method: 'GET', store, vault: secret, audit } as never)
      expect(output.pop()).not.toContain(body.password)
    } finally { store.close() }
  })

  it('stores credentials separately, validates routes, and resolves exact and wildcard domains', async () => {
    const store = new HubStore(':memory:')
    const secret = await vault()
    try {
      const route = store.saveProxyRoute({ name: 'Gateway', domainPattern: '*.example.com', proxyUrl: 'socks5h://[::1]:1080', username: 'agent', enabled: true }, secret.encrypt('hidden'))
      expect(store.listProxyRoutes()[0]).toEqual(expect.objectContaining({ id: route.id, hasPassword: true, domainPattern: '*.example.com' }))
      expect(JSON.stringify(store.listProxyRoutes())).not.toContain('hidden')
      expect(store.resolveProxyRoute('api.example.com')?.id).toBe(route.id)
      expect(store.resolveProxyRoute('example.com')).toBeNull()
      expect(store.resolveProxyRoute('other.test')).toBeNull()
      const exact = store.saveProxyRoute({ name: 'Exact', domainPattern: 'api.example.com', proxyUrl: 'http://127.0.0.1:8080', username: '', enabled: true }, '')
      expect(store.resolveProxyRoute('api.example.com')?.id).toBe(exact.id)
      expect(() => store.saveProxyRoute({ name: 'Bad', domainPattern: 'bad.example.com', proxyUrl: 'http://user:pass@127.0.0.1:8080', username: '', enabled: true }, '')).toThrow('Proxy URL')
    } finally { store.close() }
  })

  it('routes an allowed HTTPS domain through an authenticated SOCKS5 upstream and denies other domains', async () => {
    const store = new HubStore(':memory:')
    const secret = await vault()
    let receivedHost = '', receivedAuth = ''
    const upstream = createServer(socket => { void (async () => {
      const read = reader(socket)
      expect([...await read(3)]).toEqual([5, 1, 2])
      socket.write(Buffer.from([5, 2]))
      const auth = await read(2)
      const username = await read(auth[1]!)
      const passwordLength = (await read(1))[0]!
      const password = await read(passwordLength)
      receivedAuth = `${username.toString()}:${password.toString()}`
      socket.write(Buffer.from([1, 0]))
      const request = await read(5)
      receivedHost = (await read(request[4]!)).toString()
      expect((await read(2)).readUInt16BE(0)).toBe(443)
      socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
      socket.write(await read(4))
    })().catch(error => socket.destroy(error)) })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('Mock upstream did not bind')
    store.saveProxyRoute({ name: 'Gateway', domainPattern: 'cloud.example.com', proxyUrl: `socks5h://127.0.0.1:${address.port}`, username: 'agent', enabled: true }, secret.encrypt('secret'))
    const gateway = new ProxyGateway(store, secret)
    try {
      const url = new URL(await gateway.start())
      const allowed = await socksConnect(url, 'cloud.example.com')
      expect(allowed.response[1]).toBe(0)
      allowed.socket.write('ping')
      expect((await allowed.read(4)).toString()).toBe('ping')
      allowed.socket.destroy()
      const denied = await socksConnect(url, 'other.example.com')
      expect(denied.response[1]).toBe(2)
      denied.socket.destroy()
      expect(receivedHost).toBe('cloud.example.com')
      expect(receivedAuth).toBe('agent:secret')
    } finally {
      await gateway.close()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
      store.close()
    }
  })

  it('tunnels through an authenticated HTTP CONNECT upstream', async () => {
    const store = new HubStore(':memory:')
    const secret = await vault()
    let connectRequest = ''
    const upstream = createServer(socket => {
      let header = Buffer.alloc(0), connected = false
      socket.on('data', chunk => {
        if (connected) { socket.write(chunk); return }
        header = Buffer.concat([header, chunk])
        const end = header.indexOf('\r\n\r\n')
        if (end < 0) return
        connectRequest = header.subarray(0, end + 4).toString()
        connected = true
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (header.length > end + 4) socket.write(header.subarray(end + 4))
      })
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('Mock upstream did not bind')
    store.saveProxyRoute({ name: 'HTTP', domainPattern: 'cloud.example.com', proxyUrl: `http://127.0.0.1:${address.port}`, username: 'agent', enabled: true }, secret.encrypt('secret'))
    const gateway = new ProxyGateway(store, secret)
    try {
      const url = new URL(await gateway.start())
      const client = await socksConnect(url, 'cloud.example.com')
      expect(client.response[1]).toBe(0)
      client.socket.write('ping')
      expect((await client.read(4)).toString()).toBe('ping')
      client.socket.destroy()
      expect(connectRequest).toContain('CONNECT cloud.example.com:443 HTTP/1.1')
      expect(connectRequest).toContain(`Proxy-Authorization: Basic ${Buffer.from('agent:secret').toString('base64')}`)
    } finally {
      await gateway.close()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
      store.close()
    }
  })
})
