import { createServer, connect, type Server, type Socket } from 'node:net'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { domainToASCII } from 'node:url'
import type { SecretVault } from './crypto.js'
import type { HubStore } from './db.js'
import type { StoredProxyRoute } from './persistence/proxy-route-repository.js'

class SocketReader {
  private buffer = Buffer.alloc(0)
  private failure: Error | null = null
  private wake: (() => void) | null = null
  private readonly onData = (chunk: Buffer) => { this.buffer = Buffer.concat([this.buffer, chunk]); this.wake?.() }
  private readonly onEnd = () => { this.failure = new Error('Connection closed'); this.wake?.() }
  private readonly onError = (error: Error) => { this.failure = error; this.wake?.() }

  constructor(private readonly socket: Socket) {
    socket.on('data', this.onData).on('end', this.onEnd).on('close', this.onEnd).on('error', this.onError)
  }

  private async wait(): Promise<void> {
    if (this.failure) throw this.failure
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { this.wake = null; reject(new Error('Proxy handshake timed out')) }, 10_000)
      this.wake = () => { clearTimeout(timer); this.wake = null; resolve() }
    })
    if (this.failure) throw this.failure
  }

  async read(size: number): Promise<Buffer> {
    while (this.buffer.length < size) await this.wait()
    const result = this.buffer.subarray(0, size)
    this.buffer = this.buffer.subarray(size)
    return result
  }

  async until(marker: Buffer, maxLength = 8192): Promise<Buffer> {
    let position = this.buffer.indexOf(marker)
    while (position < 0) {
      if (this.buffer.length > maxLength) throw new Error('Proxy handshake is too large')
      await this.wait()
      position = this.buffer.indexOf(marker)
    }
    if (position + marker.length > maxLength) throw new Error('Proxy handshake is too large')
    return this.read(position + marker.length)
  }

  release(): Buffer {
    this.socket.pause()
    this.socket.off('data', this.onData).off('end', this.onEnd).off('close', this.onEnd).off('error', this.onError)
    return this.buffer
  }
}

const openSocket = (hostname: string, port: number): Promise<Socket> => new Promise((resolve, reject) => {
  const socket = connect({ host: hostname.replace(/^\[|\]$/gu, ''), port })
  const timer = setTimeout(() => { socket.destroy(); reject(new Error('Proxy connection timed out')) }, 10_000)
  socket.once('connect', () => { clearTimeout(timer); socket.off('error', fail); resolve(socket) })
  const fail = (error: Error) => { clearTimeout(timer); reject(error) }
  socket.once('error', fail)
})

const connectUpstream = async (route: StoredProxyRoute, destination: string, vault: SecretVault): Promise<{ socket: Socket; pending: Buffer }> => {
  const url = new URL(route.proxyUrl)
  const socket = await openSocket(url.hostname, Number(url.port))
  const reader = new SocketReader(socket)
  const password = route.passwordEncrypted ? vault.decrypt(route.passwordEncrypted) : ''
  try {
    if (url.protocol === 'http:') {
      const auth = route.username ? `Proxy-Authorization: Basic ${Buffer.from(`${route.username}:${password}`).toString('base64')}\r\n` : ''
      socket.write(`CONNECT ${destination}:443 HTTP/1.1\r\nHost: ${destination}:443\r\n${auth}\r\n`)
      const response = (await reader.until(Buffer.from('\r\n\r\n'))).toString('latin1')
      if (!/^HTTP\/1\.[01] 200(?: |\r\n)/u.test(response)) throw new Error('Upstream HTTP proxy refused connection')
    } else {
      const authenticated = Boolean(route.username)
      socket.write(Buffer.from([5, 1, authenticated ? 2 : 0]))
      const selection = await reader.read(2)
      if (selection[0] !== 5 || selection[1] !== (authenticated ? 2 : 0)) throw new Error('Upstream SOCKS5 authentication method rejected')
      if (authenticated) {
        const username = Buffer.from(route.username), secret = Buffer.from(password)
        if (username.length > 255 || secret.length > 255) throw new Error('Proxy credentials are too long for SOCKS5')
        socket.write(Buffer.concat([Buffer.from([1, username.length]), username, Buffer.from([secret.length]), secret]))
        const result = await reader.read(2)
        if (result[0] !== 1 || result[1] !== 0) throw new Error('Upstream SOCKS5 authentication failed')
      }
      const hostname = Buffer.from(destination, 'ascii')
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hostname.length]), hostname, Buffer.from([443 >> 8, 443 & 255])]))
      const result = await reader.read(4)
      if (result[0] !== 5 || result[1] !== 0) throw new Error('Upstream SOCKS5 refused connection')
      const addressLength = result[3] === 1 ? 4 : result[3] === 4 ? 16 : result[3] === 3 ? (await reader.read(1))[0]! : 0
      if (!addressLength) throw new Error('Invalid upstream SOCKS5 response')
      await reader.read(addressLength + 2)
    }
    return { socket, pending: reader.release() }
  } catch (error) {
    reader.release()
    socket.destroy()
    throw error
  }
}

export class ProxyGateway {
  private readonly server: Server
  private readonly sockets = new Set<Socket>()
  private readonly localPassword = randomBytes(24).toString('hex')
  url = ''

  constructor(private readonly store: HubStore, private readonly vault: SecretVault) {
    this.server = createServer(socket => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      void this.handle(socket)
    })
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => { this.server.off('error', reject); resolve() })
    })
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('Proxy gateway did not bind a TCP port')
    this.url = `socks5h://codybothub:${this.localPassword}@127.0.0.1:${address.port}`
    return this.url
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()))
  }

  private async handle(client: Socket): Promise<void> {
    const reader = new SocketReader(client)
    let upstream: Socket | undefined
    try {
      const greeting = await reader.read(2)
      const methodCount = greeting[1]!
      if (greeting[0] !== 5 || methodCount < 1 || methodCount > 16) throw new Error('Invalid SOCKS5 greeting')
      const methods = await reader.read(methodCount)
      if (!methods.includes(2)) throw new Error('SOCKS5 password method is required')
      client.write(Buffer.from([5, 2]))
      const authVersion = (await reader.read(1))[0]
      const usernameLength = (await reader.read(1))[0]!
      const username = await reader.read(usernameLength)
      const passwordLength = (await reader.read(1))[0]!
      const password = await reader.read(passwordLength)
      const expected = Buffer.from(this.localPassword)
      const authorized = authVersion === 1 && username.toString() === 'codybothub' && password.length === expected.length && timingSafeEqual(password, expected)
      client.write(Buffer.from([1, authorized ? 0 : 1]))
      if (!authorized) { reader.release(); client.end(); return }
      const request = await reader.read(4)
      if (request[0] !== 5 || request[1] !== 1 || request[2] !== 0 || request[3] !== 3) throw new Error('SOCKS5 domain CONNECT is required')
      const length = (await reader.read(1))[0]!
      if (!length) throw new Error('Missing SOCKS5 target domain')
      const rawHost = (await reader.read(length)).toString('ascii')
      const port = (await reader.read(2)).readUInt16BE(0)
      const hostname = domainToASCII(rawHost.toLowerCase())
      const route = hostname && port === 443 ? this.store.resolveProxyRoute(hostname) : null
      if (!route) {
        reader.release()
        client.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]))
        return
      }
      const connection = await connectUpstream(route, hostname, this.vault)
      upstream = connection.socket
      client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
      const pending = reader.release()
      if (pending.length) upstream.write(pending)
      if (connection.pending.length) client.write(connection.pending)
      client.on('error', () => upstream?.destroy())
      client.on('close', () => upstream?.destroy())
      upstream.on('error', () => client.destroy())
      upstream.on('close', () => client.destroy())
      client.pipe(upstream).pipe(client)
      client.resume()
      upstream.resume()
    } catch {
      client.destroy()
      upstream?.destroy()
    }
  }
}
