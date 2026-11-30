import type { ProxyRouteInput } from '@cody-bot-hub/contracts/platform'
import type { SecretVault } from '../crypto.js'
import { bool, HttpError, matchId, optional, readJson, required, sendJson, type AuthenticatedRouteContext } from './common.js'

export const handleProxyRoute = async ({ request, response, url, method, store, vault, audit }: AuthenticatedRouteContext & { vault: SecretVault }): Promise<boolean> => {
  if (!/^\/api\/proxy-routes(?:\/|$)/u.test(url.pathname)) return false
  if (method === 'GET' && url.pathname === '/api/proxy-routes') {
    sendJson(response, 200, store.listProxyRoutes())
    return true
  }
  const id = matchId(url.pathname, '/api/proxy-routes/')
  if (method === 'DELETE' && id) {
    if (!store.deleteProxyRoute(id)) throw new HttpError(404, 'Proxy route not found')
    audit('proxy.delete', 'proxy_route', id, '删除代理路由')
    sendJson(response, 204, null)
    return true
  }
  if ((method === 'POST' && url.pathname === '/api/proxy-routes') || (method === 'PUT' && id)) {
    const body = await readJson(request)
    const input: ProxyRouteInput = {
      name: required(body, 'name'), domainPattern: required(body, 'domainPattern'), proxyUrl: required(body, 'proxyUrl'),
      username: optional(body, 'username'), enabled: bool(body.enabled, true),
    }
    const password = typeof body.password === 'string' ? body.password : ''
    if (password.length > 512) throw new HttpError(400, 'Proxy password is too long')
    if (password && !input.username) throw new HttpError(400, 'Proxy username is required when setting a password')
    const encrypted = bool(body.clearPassword) || !input.username ? '' : password ? vault.encrypt(password) : undefined
    const result = store.saveProxyRoute(input, encrypted, id ?? undefined)
    audit(id ? 'proxy.update' : 'proxy.create', 'proxy_route', result.id, `${id ? '更新' : '添加'}代理路由：${result.name}`, { domainPattern: result.domainPattern, enabled: result.enabled })
    sendJson(response, id ? 200 : 201, result)
    return true
  }
  throw new HttpError(404, 'Route not found')
}
