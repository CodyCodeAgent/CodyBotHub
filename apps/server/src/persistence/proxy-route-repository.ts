import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import type { ProxyRouteInput, ProxyRouteRecord } from '@cody-bot-hub/contracts/platform'
import { databaseNow as now, type DatabaseRow as Row } from '../db-values.js'

export interface StoredProxyRoute extends ProxyRouteRecord {
  passwordEncrypted: string
}

const domainPattern = (value: string): string => {
  const trimmed = value.trim().toLowerCase()
  const wildcard = trimmed.startsWith('*.')
  const domain = domainToASCII(wildcard ? trimmed.slice(2) : trimmed)
  if (!domain || domain.length > 253 || isIP(domain) || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(domain)) {
    throw new RangeError('Invalid proxy domain pattern')
  }
  return `${wildcard ? '*.' : ''}${domain}`
}

const proxyUrl = (value: string): string => {
  let url: URL
  try { url = new URL(value.trim()) } catch { throw new RangeError('Invalid proxy URL') }
  if (!['http:', 'socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname || !url.port || url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new RangeError('Proxy URL must be an HTTP or SOCKS5 address with a port and no credentials')
  }
  return url.toString()
}

export const matchesProxyDomain = (pattern: string, host: string): boolean =>
  pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) && host !== pattern.slice(2) : host === pattern

export class ProxyRouteRepository {
  constructor(readonly db: DatabaseSync) {}

  private fromRow(row: Row): StoredProxyRoute {
    const passwordEncrypted = String(row.password_encrypted)
    return {
      id: String(row.id), name: String(row.name), domainPattern: String(row.domain_pattern), proxyUrl: String(row.proxy_url),
      username: String(row.username), hasPassword: Boolean(passwordEncrypted), passwordEncrypted, enabled: Boolean(row.enabled),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }
  }

  private publicRecord(row: StoredProxyRoute): ProxyRouteRecord {
    const { passwordEncrypted: _passwordEncrypted, ...record } = row
    return record
  }

  listProxyRoutes(): ProxyRouteRecord[] {
    return (this.db.prepare('SELECT * FROM proxy_routes ORDER BY domain_pattern').all() as Row[]).map(row => this.publicRecord(this.fromRow(row)))
  }

  getProxyRoute(id: string): StoredProxyRoute | null {
    const row = this.db.prepare('SELECT * FROM proxy_routes WHERE id = ?').get(id) as Row | undefined
    return row ? this.fromRow(row) : null
  }

  resolveProxyRoute(hostname: string): StoredProxyRoute | null {
    const host = domainToASCII(hostname.toLowerCase())
    if (!host) return null
    const rows = (this.db.prepare('SELECT * FROM proxy_routes WHERE enabled = 1').all() as Row[]).map(row => this.fromRow(row))
    return rows.filter(route => matchesProxyDomain(route.domainPattern, host))
      .sort((a, b) => (a.domainPattern.startsWith('*.') ? 1 : 0) - (b.domainPattern.startsWith('*.') ? 1 : 0) || b.domainPattern.length - a.domainPattern.length)[0] ?? null
  }

  saveProxyRoute(input: ProxyRouteInput, passwordEncrypted: string | undefined, id?: string): ProxyRouteRecord {
    const name = input.name.trim()
    if (!name || name.length > 100) throw new RangeError('Proxy name must be 1–100 characters')
    const pattern = domainPattern(input.domainPattern)
    const address = proxyUrl(input.proxyUrl)
    const username = input.username.trim()
    if (username.length > 100 || (username && !/^[\x21-\x7e]+$/u.test(username))) throw new RangeError('Invalid proxy username')
    const existing = id ? this.getProxyRoute(id) : null
    if (id && !existing) throw new RangeError('Proxy route not found')
    const routeId = id ?? randomUUID(), timestamp = now()
    this.db.prepare(`INSERT INTO proxy_routes (id, name, domain_pattern, proxy_url, username, password_encrypted, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, domain_pattern = excluded.domain_pattern, proxy_url = excluded.proxy_url,
      username = excluded.username, password_encrypted = excluded.password_encrypted, enabled = excluded.enabled, updated_at = excluded.updated_at`)
      .run(routeId, name, pattern, address, username, passwordEncrypted === undefined ? existing?.passwordEncrypted ?? '' : passwordEncrypted, input.enabled ? 1 : 0, existing?.createdAt ?? timestamp, timestamp)
    return this.publicRecord(this.getProxyRoute(routeId)!)
  }

  deleteProxyRoute(id: string): boolean {
    return this.db.prepare('DELETE FROM proxy_routes WHERE id = ?').run(id).changes > 0
  }
}
