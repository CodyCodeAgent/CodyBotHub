<script setup lang="ts">
import { Edit3, Plus, Save, Server, Trash2, X } from 'lucide-vue-next'
import { onMounted, reactive, ref } from 'vue'
import { api } from '../api'
import type { ProxyRoute } from '../types'

const routes = ref<ProxyRoute[]>([])
const dialogOpen = ref(false), saving = ref(false), error = ref('')
const form = reactive({ id: '', name: '', domainPattern: '', proxyUrl: '', username: '', password: '', clearPassword: false, enabled: true })
const load = async () => { routes.value = await api.proxyRoutes() }
onMounted(() => { void load().catch(value => { error.value = value instanceof Error ? value.message : '代理路由加载失败' }) })

const open = (route?: ProxyRoute) => {
  Object.assign(form, route ? { id: route.id, name: route.name, domainPattern: route.domainPattern, proxyUrl: route.proxyUrl, username: route.username, password: '', clearPassword: false, enabled: route.enabled }
    : { id: '', name: '', domainPattern: '', proxyUrl: '', username: '', password: '', clearPassword: false, enabled: true })
  error.value = ''
  dialogOpen.value = true
}
const save = async () => {
  saving.value = true; error.value = ''
  try {
    await api.saveProxyRoute({ name: form.name, domainPattern: form.domainPattern, proxyUrl: form.proxyUrl, username: form.username, password: form.password, clearPassword: form.clearPassword, enabled: form.enabled }, form.id || undefined)
    dialogOpen.value = false
    await load()
  } catch (value) { error.value = value instanceof Error ? value.message : '保存失败' }
  finally { saving.value = false }
}
const remove = async (route: ProxyRoute) => {
  if (!window.confirm(`删除代理路由“${route.name}”？`)) return
  error.value = ''
  try { await api.deleteProxyRoute(route.id); await load() }
  catch (value) { error.value = value instanceof Error ? value.message : '删除失败' }
}
</script>

<template>
  <section class="panel">
    <div class="panel-header"><div><h2><Server :size="16" />代理路由</h2><p class="panel-description">按目标域名为 Agent 配置 HTTPS 出口。AI 会获知域名和本机代理入口；上游地址及密码只由服务端使用。</p></div><button class="button" @click="open()"><Plus :size="16" />添加路由</button></div>
    <div v-if="error && !dialogOpen" class="error-banner" role="alert">{{ error }}</div>
    <div v-if="!routes.length" class="empty"><Server :size="34" /><strong>还没有代理路由</strong><span>添加后，新任务可根据域名使用平台代理入口。</span></div>
    <div v-else class="source-list">
      <article v-for="route in routes" :key="route.id" class="source-card">
        <div><div class="source-title"><strong>{{ route.name }}</strong><span :class="['badge', route.enabled ? 'green' : '']">{{ route.enabled ? '已启用' : '已停用' }}</span></div><div class="mono muted">{{ route.domainPattern }} → {{ route.proxyUrl }}</div><p>仅 HTTPS 443 · {{ route.username ? `账号 ${route.username}` : '无账号' }}{{ route.hasPassword ? ' · 密码已保存' : '' }}</p></div>
        <div class="actions"><button class="icon-button" title="编辑" @click="open(route)"><Edit3 :size="16" /></button><button class="icon-button danger-icon" title="删除" @click="remove(route)"><Trash2 :size="16" /></button></div>
      </article>
    </div>
  </section>

  <div v-if="dialogOpen" class="dialog-backdrop" @click.self="dialogOpen = false"><form class="dialog large" @submit.prevent="save"><header class="dialog-header"><div><h2>{{ form.id ? '编辑代理路由' : '添加代理路由' }}</h2><p>支持精确域名或 *.example.com。代理密码不会返回到页面。</p></div><button type="button" class="icon-button" @click="dialogOpen = false"><X :size="18" /></button></header><div class="dialog-body">
    <div class="field-grid"><div class="field"><label for="proxy-name">名称</label><input id="proxy-name" v-model="form.name" required maxlength="100" placeholder="CN 出口" /></div><div class="field"><label for="proxy-domain">目标域名</label><input id="proxy-domain" v-model="form.domainPattern" required placeholder="cloud.example.com" /></div></div>
    <div class="field"><label for="proxy-url">上游代理地址</label><input id="proxy-url" v-model="form.proxyUrl" required placeholder="socks5h://proxy.example.com:1080" /><small>支持 http://、socks5://、socks5h://；不在地址中填写账号和密码。</small></div>
    <div class="field-grid"><div class="field"><label for="proxy-username">代理账号</label><input id="proxy-username" v-model="form.username" autocomplete="off" placeholder="可选" /></div><div class="field"><label for="proxy-password">代理密码</label><input id="proxy-password" v-model="form.password" type="password" autocomplete="new-password" :placeholder="form.id && routes.find(item => item.id === form.id)?.hasPassword ? '留空则保留原密码' : '可选'" /></div></div>
    <label v-if="form.id && routes.find(item => item.id === form.id)?.hasPassword" class="check-card"><input v-model="form.clearPassword" type="checkbox" /><span>清除已保存的密码</span></label>
    <label class="check-card"><input v-model="form.enabled" type="checkbox" /><span>启用这条路由</span></label>
    <div v-if="error" class="error-banner" role="alert">{{ error }}</div>
  </div><footer class="dialog-actions"><button type="button" class="ghost-button" @click="dialogOpen = false">取消</button><button class="button" :disabled="saving"><Save :size="16" />{{ saving ? '保存中…' : '保存路由' }}</button></footer></form></div>
</template>
