import path from 'node:path'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { SecretVault } from './crypto.js'
import { HubStore } from './db.js'
import { createHubServer } from './http.js'
import { CodyBotRuntime } from './runtime.js'
import { FeishuBotManager } from './feishu.js'
import { FeishuProvisioningService } from './provisioning.js'
import { SkillSyncService } from './skills.js'
import { CopilotService } from './copilot.js'
import { HubTaskService } from './tasks.js'
import { ScheduledTaskService } from './scheduled.js'
import { readRuntimeConfig } from './runtime-config.js'
import { ProxyGateway } from './proxy-gateway.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repositoryRoot = path.resolve(here, '../../..')
const dataDir = process.env.CODY_BOT_HUB_DATA_DIR ?? path.join(repositoryRoot, '.data')
const webDist = process.env.CODY_BOT_HUB_WEB_DIST ?? path.join(repositoryRoot, 'apps/web/dist')
const host = process.env.CODY_BOT_HUB_HOST ?? '127.0.0.1'
const port = Number(process.env.CODY_BOT_HUB_PORT ?? 4310)
const startedAt = new Date()
const runtimeConfig = readRuntimeConfig()

const store = new HubStore(path.join(dataDir, 'cody-bot-hub.sqlite'))
if (runtimeConfig.initialRuntime && !store.db.prepare('SELECT id FROM platform_settings WHERE id = 1').get()) {
  store.setPlatformSettings({ ...store.getPlatformSettings(), defaultRuntimeKind: runtimeConfig.initialRuntime })
}
const interrupted = store.recoverInterruptedWork()
if (interrupted.jobs || interrupted.messages || interrupted.tasks) console.warn(`[startup] recovered interrupted work: jobs=${interrupted.jobs} messages=${interrupted.messages} tasks=${interrupted.tasks}; queued jobs will resume`)
const interruptedTools = store.recoverInterruptedToolExecutions()
if (interruptedTools) console.warn(`[startup] marked ${interruptedTools} interrupted tool executions as failed; external state requires manual review`)
const vault = await SecretVault.open(dataDir)
const proxyGateway = new ProxyGateway(store, vault)
const proxyGatewayUrl = await proxyGateway.start()
process.env.CODY_BOT_HUB_PROXY_URL = proxyGatewayUrl
const runtimeDirectory = path.join(dataDir, 'runtime')
mkdirSync(runtimeDirectory, { recursive: true })
const runtime = new CodyBotRuntime(store, runtimeDirectory, runtimeConfig.commands, Number(process.env.CODY_BOT_HUB_TURN_TIMEOUT_MS ?? 15 * 60 * 1000), proxyGatewayUrl)
console.info(`[startup] default AI engine: ${store.getPlatformSettings().defaultRuntimeKind ?? 'codex'}; engines initialize on demand`)
const feishu = new FeishuBotManager(store, vault, runtime, path.join(dataDir, 'attachments'))
runtime.setToolPackageInvoker((call, binding) => feishu.invokeToolPackage(call, binding))
const provisioning = new FeishuProvisioningService(store, vault, () => feishu.reload())
const skills = new SkillSyncService(store, path.join(dataDir, 'skill-sources'))
const copilot = new CopilotService(store, runtime, (botId, query) => feishu.resolveObservedUserIdentities(botId, query))
runtime.setCopilotToolInvoker(call => copilot.invokeTool(call))
const tasks = new HubTaskService(store, runtime)
const scheduled = new ScheduledTaskService(store, runtime, skills, dataDir, {
  send: (botId, chatId, card, uuid) => feishu.sendScheduledCard(botId, chatId, card, uuid),
  update: (botId, messageId, card) => feishu.updateScheduledCard(botId, messageId, card),
  mayApprove: (botId, packageId, actorId) => feishu.mayApproveScheduled(botId, packageId, actorId),
})
feishu.setScheduledActionHandler((botId, actorId, actionId, reject) => scheduled.onAction(botId, actorId, actionId, reject))
const server = createHubServer({
  store, vault, runtime, webDist, provisioning, skills, copilot, tasks, scheduled,
  mcpToken: process.env.CODY_BOT_HUB_MCP_TOKEN ?? '', mcpPrincipal: process.env.CODY_BOT_HUB_MCP_PRINCIPAL ?? 'mcp-client',
  onConfigurationChanged: () => feishu.reload(),
  onMessageRetry: () => feishu.resumeQueuedJobs(),
  getDeploymentStatus: () => {
    const status = feishu.deploymentStatus(), taskHealth = tasks.health()
    return { ...status, draining: status.draining || taskHealth.draining, activeJobs: status.activeJobs + taskHealth.activeTasks + scheduled.health().activeTasks, queuedJobs: store.systemHealth().queue.queued + taskHealth.queuedTasks + scheduled.health().queuedTasks }
  },
  getSystemHealth: () => {
    const checkedAt = new Date(), storeHealth = store.systemHealth(), feishuHealth = feishu.health(), runtimeHealth = runtime.health()
    const defaultKind = store.getPlatformSettings().defaultRuntimeKind ?? 'codex'
    const attention = feishuHealth.draining || !storeHealth.database.ok || storeHealth.queue.staleProcessing > 0 || feishuHealth.connectedProviders < feishuHealth.configuredBots || runtimeHealth.engines.some(engine => engine.kind === defaultKind && Boolean(engine.error))
    return {
      status: attention ? 'attention' : 'healthy', checkedAt: checkedAt.toISOString(), startedAt: startedAt.toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((checkedAt.getTime() - startedAt.getTime()) / 1_000)), store: storeHealth, feishu: feishuHealth, runtime: runtimeHealth,
    }
  },
})

let nextThreadProfileRefreshAt = 0
const refreshThreadProfiles = () => {
  try {
    const settings = store.getPlatformSettings()
    if (Date.now() < nextThreadProfileRefreshAt) return
    nextThreadProfileRefreshAt = Date.now() + settings.threadProfileRefreshIntervalSeconds * 1_000
    const result = store.processThreadProfileJobs(settings.threadProfileBatchSize)
    if (result.processed || result.failed) console.info(`[thread-profiles] processed=${result.processed} failed=${result.failed}`)
  } catch (error) {
    console.error('[thread-profiles] worker failed:', error)
  }
}
const threadProfileTimer = setInterval(refreshThreadProfiles, 1_000)
threadProfileTimer.unref()
setImmediate(refreshThreadProfiles)

server.listen(port, host, () => {
  console.log(`CodyBotHub listening on http://${host}:${port}`)
  void feishu.start()
  tasks.resumeQueuedTasks()
  scheduled.start()
})

let shuttingDown = false
const shutdown = async (signal: string) => {
  if (shuttingDown) return
  shuttingDown = true
  clearInterval(threadProfileTimer)
  feishu.beginDrain()
  tasks.beginDrain()
  scheduled.beginDrain()
  console.info(`[shutdown] ${signal} received; waiting for ${feishu.deploymentStatus().activeJobs + tasks.health().activeTasks} active jobs`)
  await Promise.all([feishu.waitForIdle(), tasks.waitForIdle(), scheduled.waitForIdle()])
  await scheduled.stop()
  console.info('[shutdown] active jobs completed; stopping providers and runtime')
  feishu.stop()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  await runtime.dispose()
  await proxyGateway.close()
  store.close()
  process.exit(0)
}
process.on('SIGUSR2', () => { feishu.beginDrain(); tasks.beginDrain(); scheduled.beginDrain() })
process.on('SIGUSR1', () => { if (!shuttingDown) { feishu.cancelDrain(); tasks.cancelDrain(); scheduled.cancelDrain() } })
process.on('SIGINT', () => { void shutdown('SIGINT').catch(error => { console.error('[shutdown] failed:', error); process.exit(1) }) })
process.on('SIGTERM', () => { void shutdown('SIGTERM').catch(error => { console.error('[shutdown] failed:', error); process.exit(1) }) })
