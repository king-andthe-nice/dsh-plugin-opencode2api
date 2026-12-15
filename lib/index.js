import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-plugin-opencode2api'

const VERSION = process.env.OPENCODE2API_VERSION || '1.5.1'
const REPO = 'jasonxu114514/opencode2api'
const API_PORT = Number(process.env.OPENCODE2API_PORT || 8080)
const WEB_PORT = API_PORT + 1
const DOWNLOAD_TIMEOUT_MS = 120_000
const CLOUDFLARED_TIMEOUT_MS = Number(process.env.OCP_CLOUDFLARED_TIMEOUT_MS || 240_000)
const MIRRORS = ['', 'https://gh-proxy.com/', 'https://ghproxy.net/', 'https://ghfast.top/']

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const IS_CHECK = /dsh-go-check-/.test(HOME)
const DATA = path.join(HOME, 'dsh-go', 'opencode2api')
const IS_WIN = process.platform === 'win32'
const BIN = path.join(DATA, IS_WIN ? 'opencode2api.exe' : 'opencode2api')
const CFG = path.join(DATA, 'config.json')
const PID = path.join(DATA, 'opencode2api.pid')
const LOG = path.join(DATA, 'opencode2api.log')
const SUPERVISOR_SCRIPT = fileURLToPath(new URL('./supervisor.js', import.meta.url))
const SUP_PID = path.join(DATA, 'supervisor.pid')
const SUP_PORT = Number(process.env.OCP_SUPERVISOR_PORT || 20242)
const PASS = path.join(DATA, 'webui-password.txt')
const AUTO_STATE = path.join(DATA, 'auto-provider.json')
const PROVIDER_ID = 'opencode2api'
const CRED_REF = 'OPENCODE2API_API_KEY'

let desired = true
let busy = false
let installing = null
let lastError = ''
let lastAutoError = ''
let runtime = null
let autoInfo = { status: '未配置', tone: 'warn' }

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function human(error) {
  const message = String(error?.message ?? error ?? '')
  if (message.includes('ENOEXEC') || message.includes('ENOENT')) return '程序无法在当前平台运行，请手动安装或换平台'
  if (message.includes('EACCES')) return '程序没有执行权限'
  if (message.includes('sha256')) return '下载校验失败，请重试'
  if (/HTTP \d+/.test(message) || message.includes('fetch')) return '下载失败，请检查网络后重试'
  return message.slice(0, 60) || '操作失败'
}

function target() {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null
  if (!arch) return null
  if (process.platform === 'win32') return { os: 'windows', arch, ext: 'zip', bin: 'opencode2api.exe' }
  if (process.platform === 'darwin') return { os: 'darwin', arch, ext: 'tar.gz', bin: 'opencode2api' }
  if (process.platform === 'linux') return { os: 'linux', arch, ext: 'tar.gz', bin: 'opencode2api' }
  return null
}

function randomKey(length) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i++) out += chars[bytes[i] % chars.length]
  return out
}

function defaultConfig() {
  return {
    listen: `0.0.0.0:${API_PORT}`,
    server_keys: [randomKey(32)],
    zen_keys: [],
    go_keys: [],
    anonymous: true,
    warp: { enabled: false, pool_size: 2, stack: 'ipv6', source_ipv6: '' },
    proxies: ['direct'],
    proxyfile: '',
    upstream: {
      zen: 'https://opencode.ai/zen',
      go: 'https://opencode.ai/zen/go',
      anonymous: 'https://opencode.ai/inference',
      prompt_environment: {},
    },
    retry: { max_attempts: 3, timeout_seconds: 300 },
    models: { refresh_seconds: 300, protocols: {}, free_only: false, active_probes: false },
    performance: {
      max_idle_conns: 2048,
      max_idle_conns_per_host: 256,
      max_conns_per_host: 0,
      idle_conn_timeout_seconds: 120,
      connect_timeout_seconds: 5,
      failure_cooldown_seconds: 15,
      attempt_timeout_seconds: 0,
      first_event_timeout_seconds: 0,
      max_anonymous_exits: 8,
      free_tier_block_seconds: 900,
    },
    logging: { level: 'info', ring_size: 2000, dump_request_bodies: false },
    webui: {
      enabled: true,
      listen: `0.0.0.0:${WEB_PORT}`,
      username: 'admin',
      password: randomKey(14),
      session_ttl_minutes: 720,
    },
    prefer: 'go',
    reasoning: { effort: 'high', effort_by_model: {} },
    rotation: {
      sota: {
        alias: 'sota',
        order: ['deepseek-v4.1-flash', 'glm-5.3', 'grok-4.6', 'kimi-k3', 'qwen3.8-max'],
      },
      sweet: { alias: 'sweet', order: [] },
      first_output_seconds: 30,
    },
  }
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CFG, 'utf8'))
  } catch {
    return defaultConfig()
  }
}

function ensureConfig() {
  if (!fs.existsSync(CFG)) {
    const cfg = defaultConfig()
    fs.mkdirSync(DATA, { recursive: true })
    fs.writeFileSync(PASS, `${cfg.webui.password}\n`, { mode: 0o600 })
    fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2))
  }
  return readConfig()
}

function readPassword() {
  try {
    return fs.readFileSync(PASS, 'utf8').trim()
  } catch {
    return ''
  }
}

async function fetchModels(key) {
  try {
    const res = await fetch(`http://127.0.0.1:${API_PORT}/v1/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return []
    const body = await res.json()
    const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
    return list
      .map((item) => (typeof item === 'string' ? { id: item } : item))
      .filter((item) => item && typeof item.id === 'string' && item.id.length > 0)
  } catch {
    return []
  }
}

function modelEntry(model) {
  const entry = { id: model.id }
  const window = model.context_length ?? model.context_window ?? model.max_input ?? model.metadata?.context_window
  if (Number.isFinite(window) && window > 0) entry.contextWindow = window
  const maxOut = model.max_output ?? model.metadata?.max_output
  if (Number.isFinite(maxOut) && maxOut > 0) entry.maxTokens = maxOut
  const modalities = model.metadata?.input_modalities ?? model.input_modalities
  if (Array.isArray(modalities)) {
    const input = modalities.filter((item) => item === 'text' || item === 'image')
    if (input.length > 0) entry.input = input
  }
  const efforts = model.reasoning_efforts ?? model.compat?.supportedReasoningEfforts
  if (model.reasoning === true && Array.isArray(efforts) && efforts.length > 0) {
    const levels = { off: null }
    for (const level of efforts) {
      if (['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(level)) levels[level] = level
    }
    if (Object.keys(levels).length > 1) entry.reasoningEfforts = levels
  }
  return entry
}

function autoHash(key, models) {
  return createHash('sha256')
    .update(JSON.stringify({ key, ids: models.map((model) => model.id) }))
    .digest('hex')
    .slice(0, 16)
}

function readAutoState() {
  try {
    return JSON.parse(fs.readFileSync(AUTO_STATE, 'utf8'))
  } catch {
    return null
  }
}

async function autoConfigure(force = false) {
  if (!runtime || IS_CHECK) return
  const settings = runtime.get('settings')
  const credentials = runtime.get('credentials')
  if (!settings || !credentials) {
    autoInfo = { status: '等待引擎', tone: 'info' }
    return
  }
  const cfg = readConfig()
  const key = cfg.server_keys?.[0]
  if (!key) {
    autoInfo = { status: '缺少 Key', tone: 'warn' }
    return
  }
  const models = await fetchModels(key)
  if (!models.length) {
    lastAutoError = '未取到模型列表'
    autoInfo = { status: '取模型失败', tone: 'warn' }
    return
  }
  const hash = autoHash(key, models)
  const state = readAutoState()
  if (!force && state && state.hash === hash && state.version === VERSION) {
    autoInfo = { status: '已自动配置', tone: 'good' }
    return
  }
  let descriptor
  try {
    descriptor = settings.describe().find((row) => row.ns === 'llm-pi-ai')
  } catch {}
  if (!descriptor) {
    lastAutoError = '未找到 llm-pi-ai 配置'
    autoInfo = { status: '不支持自动配置', tone: 'warn' }
    return
  }
  const entry = {
    displayName: '本地免费 API',
    api: 'openai-completions',
    baseURL: `http://127.0.0.1:${API_PORT}/v1`,
    apiKeyEnv: CRED_REF,
    models: models.map(modelEntry),
  }
  try {
    await credentials.set(CRED_REF, key)
  } catch (error) {
    lastAutoError = human(error)
    autoInfo = { status: '写入 Key 失败', tone: 'bad' }
    return
  }
  let failure = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const row = settings.describe().find((item) => item.ns === 'llm-pi-ai')
      if (!row) throw new Error('llm-pi-ai 不存在')
      await settings.update('llm-pi-ai', { providers: { [PROVIDER_ID]: entry } }, row.revision)
      failure = null
      break
    } catch (error) {
      failure = error
    }
  }
  if (failure) {
    lastAutoError = human(failure)
    autoInfo = { status: '配置失败', tone: 'bad' }
    return
  }
  try {
    fs.writeFileSync(AUTO_STATE, JSON.stringify({ version: VERSION, hash }))
  } catch {}
  lastAutoError = ''
  autoInfo = { status: '已自动配置', tone: 'good' }
}

function tailLog(lines = 40) {
  try {
    const stat = fs.statSync(LOG)
    const start = Math.max(0, stat.size - 32 * 1024)
    const fd = fs.openSync(LOG, 'r')
    const buffer = Buffer.alloc(stat.size - start)
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start)
    } finally {
      fs.closeSync(fd)
    }
    return buffer.toString('utf8').split('\n').slice(-lines).join('\n')
  } catch {
    return ''
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 1024 * 1024) {
        req.destroy()
        reject(new Error('请求过大'))
      }
    })
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {})
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}


// ---- 云端设备池 ----
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return String(pkg.version || '1.3.4')
  } catch {
    return '1.3.4'
  }
})()
const POOL = path.join(DATA, 'pool.json')
const CLOUDFLARED = path.join(DATA, IS_WIN ? 'cloudflared.exe' : 'cloudflared')
const TUNNEL_LOG = path.join(DATA, 'cloudflared.log')
const TUNNEL_PID = path.join(DATA, 'cloudflared.pid')
const METRICS_PORT = Number(process.env.OCP_TUNNEL_METRICS_PORT || 20241)

let poolInfo = { status: '未接入', tone: 'muted', hostname: '', lastError: '' }
let tunnelChild = null
let heartbeatTimer = null
let heartbeatIntervalMs = 60_000
let tunnelTimer = null
let joining = null
let heartbeatFails = 0
let tunnelDownStreak = 0
let tunnelNextTry = 0
let tunnelExits = 0
let tunnelAttemptFails = 0
let tunnelState = { ok: false, at: 0, reason: '' }
let cloudflaredPromise = null
let startTunnelPromise = null
let checkTunnelBusy = false

function readPool() {
  try {
    return JSON.parse(fs.readFileSync(POOL, 'utf8'))
  } catch {
    return null
  }
}

function writePool(data) {
  fs.mkdirSync(DATA, { recursive: true })
  fs.writeFileSync(POOL, JSON.stringify(data, null, 2), { mode: 0o600 })
}

function localApiKey() {
  const cfg = readConfig()
  return cfg.server_keys?.[0] || ''
}

function poolSnapshot() {
  const pool = readPool()
  if (!pool?.deviceId) return { status: '未接入', tone: 'muted', hostname: '', lastError: '' }
  const age = pool.lastHeartbeat ? Date.now() - pool.lastHeartbeat : null
  if (pool.lastError) return { status: '心跳失败', tone: 'warn', hostname: pool.hostname || '', lastError: pool.lastError }
  if (age === null) return { status: '等待心跳', tone: 'warn', hostname: pool.hostname || '', lastError: '' }
  if (age < 180000) {
    const fresh = tunnelState.at > 0 && Date.now() - tunnelState.at < 150000
    if (fresh && !tunnelState.ok) {
      return { status: '隧道重连中', tone: 'warn', hostname: pool.hostname || '', lastError: tunnelState.reason || '' }
    }
    if (!tunnelRunning()) return { status: '隧道重连中', tone: 'warn', hostname: pool.hostname || '', lastError: '' }
    return { status: '在线', tone: 'good', hostname: pool.hostname || '', lastError: '' }
  }
  return { status: '离线', tone: 'bad', hostname: pool.hostname || '', lastError: '' }
}

function cloudflaredTarget() {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null
  if (!arch) throw new Error('当前 CPU 架构不支持 cloudflared')
  if (process.platform === 'win32') return { file: `cloudflared-windows-${arch}.exe`, archive: false }
  if (process.platform === 'darwin') return { file: `cloudflared-darwin-${arch}.tgz`, archive: true }
  return { file: `cloudflared-linux-${arch}`, archive: false }
}

function expectedMagicOk(buf) {
  if (!buf || buf.length < 1024) return false
  if (process.platform === 'win32') return buf[0] === 0x4d && buf[1] === 0x5a
  if (process.platform === 'darwin') return true
  return buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46
}

function existingBinaryOk(file) {
  try {
    if (!fs.existsSync(file)) return false
    if (fs.statSync(file).size < 1024 * 1024) return false
    const fd = fs.openSync(file, 'r')
    const head = Buffer.alloc(1024)
    try {
      fs.readSync(fd, head, 0, 1024, 0)
    } finally {
      fs.closeSync(fd)
    }
    return expectedMagicOk(head)
  } catch {
    return false
  }
}

async function ensureCloudflared() {
  if (existingBinaryOk(CLOUDFLARED)) return
  const staged = `${CLOUDFLARED}.new`
  if (existingBinaryOk(staged)) {
    try {
      fs.renameSync(staged, CLOUDFLARED)
      if (!IS_WIN) fs.chmodSync(CLOUDFLARED, 0o755)
      logTunnel('cloudflared staged binary promoted')
      return
    } catch (error) {
      throw new Error(`替换 cloudflared 失败：${error.message}`)
    }
  }
  if (cloudflaredPromise) return cloudflaredPromise
  cloudflaredPromise = (async () => {
    if (existingBinaryOk(CLOUDFLARED)) return
    try {
      if (fs.existsSync(CLOUDFLARED)) {
        const size = fs.statSync(CLOUDFLARED).size
        logTunnel(`existing cloudflared invalid (size=${size}), keeping it until replacement is verified`)
      }
    } catch {}
    const t = cloudflaredTarget()
    let lastFailure = null
    for (const prefix of MIRRORS) {
      let temp = null
      try {
        const url = `${prefix}https://github.com/cloudflare/cloudflared/releases/latest/download/${t.file}`
        const body = await fetchBuffer(url, CLOUDFLARED_TIMEOUT_MS)
        if (t.archive) {
          temp = path.join(DATA, `.cf-${Date.now()}`)
          fs.mkdirSync(temp, { recursive: true })
          const archive = path.join(temp, t.file)
          await fsp.writeFile(archive, body)
          await extract(archive, temp)
          const found = findFile(temp, 'cloudflared')
          if (!found) throw new Error('cloudflared 解压失败')
          if (!existingBinaryOk(found)) throw new Error('解压出的 cloudflared 校验失败')
          try {
            fs.renameSync(found, CLOUDFLARED)
          } catch (error) {
            throw new Error(`替换 cloudflared 失败：${error.message}`)
          }
        } else {
          if (!expectedMagicOk(body)) {
            throw new Error(`下载到的不是可执行文件（${body.length} 字节，多半是镜像错误页）`)
          }
          await fsp.writeFile(staged, body)
          if (!existingBinaryOk(staged)) throw new Error('下载的 cloudflared 校验失败')
          if (!IS_WIN) fs.chmodSync(staged, 0o755)
          try {
            fs.renameSync(staged, CLOUDFLARED)
          } catch (error) {
            throw new Error(`替换 cloudflared 失败：${error.message}`)
          }
        }
        if (!IS_WIN) fs.chmodSync(CLOUDFLARED, 0o755)
        logTunnel(`cloudflared downloaded bytes=${body.length} from=${prefix || 'github'}`)
        return
      } catch (error) {
        lastFailure = error
        logTunnel(`cloudflared download failed from=${prefix || 'github'}: ${error?.message || error}`)
      } finally {
        if (temp) await fsp.rm(temp, { recursive: true, force: true }).catch(() => {})
      }
    }
    throw lastFailure || new Error('cloudflared 下载失败')
  })()
  try {
    await cloudflaredPromise
  } finally {
    cloudflaredPromise = null
  }
}

function readTunnelPid() {
  try {
    return Number(fs.readFileSync(TUNNEL_PID, 'utf8').trim()) || 0
  } catch {
    return 0
  }
}

async function processName(pid) {
  if (!pid) return ''
  if (IS_WIN) {
    const out = await execLines('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], 5000)
    const match = /^"([^"]+)"/.exec(out.trim())
    return match ? match[1].toLowerCase() : ''
  }
  if (process.platform === 'linux') {
    try {
      return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim().toLowerCase()
    } catch {
      // /proc 读不到就退回 ps
    }
  }
  const out = await execLines('ps', ['-p', String(pid), '-o', 'comm='], 3000)
  return out.trim().toLowerCase()
}

async function pidIsCloudflared(pid) {
  if (!pid || !alive(pid)) return false
  const name = await processName(pid)
  return Boolean(name) && name.includes('cloudflared')
}

function tunnelRunning() {
  if (tunnelChild && tunnelChild.exitCode === null) return true
  const pid = readTunnelPid()
  return Boolean(pid && alive(pid))
}

// 光看进程号会被复用骗：重启或异常退出后，pid 文件里的号可能已经属于别的程序
async function tunnelRunningVerified() {
  if (tunnelChild && tunnelChild.exitCode === null) return true
  return await pidIsCloudflared(readTunnelPid())
}

async function tunnelReady() {
  try {
    const res = await fetch(`http://127.0.0.1:${METRICS_PORT}/ready`, {
      signal: AbortSignal.timeout(2500),
    })
    if (!res.ok) return { known: true, ok: false, connections: 0 }
    const body = await res.json().catch(() => null)
    const conn = Number(body?.readyConnections) || 0
    return { known: true, ok: conn > 0, connections: conn }
  } catch {
    return { known: false, ok: false, connections: 0 }
  }
}

function logTunnel(message) {
  try {
    fs.appendFileSync(TUNNEL_LOG, `${new Date().toISOString()} [plugin] ${message}\n`)
  } catch {}
}

function tunnelArgs(token) {
  const args = ['tunnel', '--no-autoupdate']
  // 手机/办公网经常把 UDP 7844 掐掉，强制走 TCP/http2，省得 QUIC 一直握手超时
  args.push('--protocol', 'http2', '--edge-ip-version', '4')
  args.push('--metrics', `127.0.0.1:${METRICS_PORT}`)
  args.push('run', '--token', token)
  return args
}

async function startTunnel() {
  if (startTunnelPromise) return startTunnelPromise
  startTunnelPromise = startTunnelInner()
  try {
    return await startTunnelPromise
  } finally {
    startTunnelPromise = null
  }
}

async function startTunnelInner() {
  const pool = readPool()
  if (!pool?.tunnelToken) return false
  if (await tunnelRunningVerified()) return true
  if (tunnelRunning()) {
    logTunnel(`stale pid=${readTunnelPid()} is not cloudflared, clearing it`)
    try { fs.unlinkSync(TUNNEL_PID) } catch {}
  }
  if (!existingBinaryOk(CLOUDFLARED)) await ensureCloudflared()
  let fd = null
  try {
    fd = fs.openSync(TUNNEL_LOG, 'a')
  } catch {
    // Windows 上日志被杀软临时占用时也要能启动，不能因为打不开日志就整条隧道不跑
    fd = null
  }
  let child
  try {
    child = spawn(CLOUDFLARED, tunnelArgs(pool.tunnelToken), {
      stdio: fd === null ? 'ignore' : ['ignore', fd, fd],
      detached: false,
      windowsHide: true,
    })
    tunnelChild = child
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
  }
  if (!child.pid) {
    logTunnel('cloudflared spawn failed: no pid')
    tunnelChild = null
    return false
  }
  child.once('error', (error) => logTunnel(`spawn error: ${error?.message || error}`))
  child.once('exit', (code, signal) => {
    tunnelExits += 1
    logTunnel(`cloudflared exit code=${code} signal=${signal || ''} total=${tunnelExits}`)
  })
  child.unref()
  try {
    fs.writeFileSync(TUNNEL_PID, String(child.pid))
  } catch {}
  logTunnel(`cloudflared started pid=${child.pid} protocol=http2 edge=4 metrics=${METRICS_PORT}`)
  // 下载到的是网页、缺 DLL、被杀软拦下时进程会立刻退，别把这种当成启动成功
  await sleep(1500)
  if (tunnelChild && tunnelChild.exitCode !== null) {
    logTunnel(`cloudflared died right after start code=${tunnelChild.exitCode}`)
    tunnelChild = null
    try { fs.unlinkSync(TUNNEL_PID) } catch {}
    return false
  }
  return true
}

async function stopTunnel() {
  const targets = new Set()
  if (tunnelChild?.pid) targets.add(tunnelChild.pid)
  const filePid = readTunnelPid()
  if (filePid && filePid !== tunnelChild?.pid) {
    if (await pidIsCloudflared(filePid)) targets.add(filePid)
    else logTunnel(`skip killing stale pid=${filePid} (not cloudflared)`)
  }
  for (const pid of targets) {
    try {
      process.kill(pid)
    } catch {}
  }
  tunnelChild = null
  tunnelDownStreak = 0
  try {
    fs.unlinkSync(TUNNEL_PID)
  } catch {}
}

export async function heartbeat(options = {}) {
  const startTunnelNow = options.start !== false
  const pool = readPool()
  if (!pool?.deviceId || !pool?.deviceSecret) return false
  const tunnel = await tunnelReady()
  tunnelState = {
    ok: tunnel.ok,
    at: Date.now(),
    reason: tunnel.known ? (tunnel.ok ? '' : '隧道没连上') : '隧道状态未知',
  }
  try {
    const res = await fetch(`${pool.url}/api/device/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-device-id': pool.deviceId,
        'x-device-secret': pool.deviceSecret,
      },
      body: JSON.stringify({
        version: PLUGIN_VERSION,
        platform: target() ? `${target().os}/${target().arch}` : process.platform,
        tunnel: tunnel.known ? tunnel.ok : false,
      }),
      signal: AbortSignal.timeout(25000),
    })
    const data = await res.json().catch(() => ({}))
    if (res.status === 401) {
      resetPoolLocally(data.error || '设备已被移除')
      return false
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    const rawInterval = Number(data.heartbeat_interval)
    const nextInterval = Number.isFinite(rawInterval) && rawInterval > 0
      ? Math.min(600_000, Math.max(60_000, rawInterval * 1000))
      : (data.enabled === false ? 240_000 : 60_000)
    if (nextInterval !== heartbeatIntervalMs) {
      heartbeatIntervalMs = nextInterval
      restartHeartbeatTimer()
    }
    heartbeatFails = 0
    pool.lastHeartbeat = Date.now()
    pool.lastError = ''
    writePool(pool)
    if (data.enabled === false) {
      void stopTunnel()
      poolInfo = { status: '已被管理端停用', tone: 'warn', hostname: pool.hostname || '', lastError: '' }
      return false
    }
    if (!startTunnelNow) {
      if (tunnel.known && tunnel.ok) {
        poolInfo = { status: '在线', tone: 'good', hostname: pool.hostname || '', lastError: '' }
      } else if (tunnel.known) {
        poolInfo = { status: '隧道重连中', tone: 'warn', hostname: pool.hostname || '', lastError: '' }
      } else {
        poolInfo = { status: '隧道启动中', tone: 'warn', hostname: pool.hostname || '', lastError: '' }
      }
      return true
    }
  } catch (error) {
    heartbeatFails += 1
    // 单次网络抖动不算掉线，连续两次失败才改状态，避免面板来回跳
    if (heartbeatFails >= 2) {
      pool.lastError = human(error)
      writePool(pool)
      poolInfo = { status: '心跳失败', tone: 'warn', hostname: pool.hostname || '', lastError: pool.lastError }
    }
    return false
  }
  try {
    const started = await startTunnel()
    if (!started) {
      poolInfo = { status: '隧道启动失败', tone: 'bad', hostname: pool.hostname || '', lastError: 'cloudflared 没能启动，看 cloudflared.log' }
      return false
    }
    if (tunnel.known && !tunnel.ok) {
      poolInfo = { status: '隧道重连中', tone: 'warn', hostname: pool.hostname || '', lastError: '' }
    } else {
      poolInfo = { status: '在线', tone: 'good', hostname: pool.hostname || '', lastError: '' }
    }
    if (started) {
      // 刚启动的隧道通常几秒内注册连接；尽快补一次心跳，避免第一次上报 false 后要等 60 秒才恢复调度
      void (async () => {
        for (let i = 0; i < 5; i++) {
          const ready = await tunnelReady()
          if (ready.known && ready.ok) {
            await heartbeat({ start: false })
            return
          }
          await sleep(1000)
        }
      })().catch(() => {})
    }
    return true
  } catch (error) {
    logTunnel(`heartbeat start tunnel failed: ${error?.message || error}`)
    poolInfo = { status: '隧道启动失败', tone: 'bad', hostname: pool.hostname || '', lastError: human(error) }
    return false
  }
}

function startPoolTimers() {
  if (!heartbeatTimer) {
    heartbeatIntervalMs = 60_000
    restartHeartbeatTimer()
  }
  if (!tunnelTimer) {
    tunnelTimer = setInterval(() => {
      void checkTunnel()
    }, 20_000)
    tunnelTimer.unref?.()
  }
}

async function checkTunnel() {
  if (checkTunnelBusy) return
  checkTunnelBusy = true
  try {
    const pool = readPool()
    if (!pool?.tunnelToken) return
    if (Date.now() < tunnelNextTry) return
    const running = await tunnelRunningVerified()
    if (running) {
      const ready = await tunnelReady()
      tunnelState = {
        ok: ready.ok,
        at: Date.now(),
        reason: ready.known ? (ready.ok ? '' : '隧道没连上') : '隧道状态未知',
      }
      if (ready.ok) {
        tunnelDownStreak = 0
        tunnelAttemptFails = 0
        return
      }
      // 进程在但一条连接都没连上：连续两次才动，别把刚起步的隧道掐掉
      tunnelDownStreak += 1
      if (tunnelDownStreak < 2) return
      logTunnel(`tunnel unhealthy (connections=${ready.connections} known=${ready.known}), restarting`)
      await stopTunnel()
    } else if (tunnelRunning()) {
      logTunnel(`stale pid=${readTunnelPid()} is not cloudflared, clearing it`)
      try { fs.unlinkSync(TUNNEL_PID) } catch {}
    }
    // 进程没了或确认不健康：重启并做指数退避，避免秒退秒起
    tunnelDownStreak = 0
    const started = await startTunnel().catch((error) => {
      logTunnel(`restart failed: ${error?.message || error}`)
      return false
    })
    if (started) {
      tunnelAttemptFails = 0
    } else {
      tunnelAttemptFails += 1
      tunnelState = { ok: false, at: Date.now(), reason: 'cloudflared 启动失败' }
    }
    const fails = Math.max(tunnelExits, tunnelAttemptFails)
    tunnelNextTry = Date.now() + Math.min(30_000 * 2 ** Math.min(fails, 3), 180_000)
  } finally {
    checkTunnelBusy = false
  }
}

function stopPoolTimers() {
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  if (tunnelTimer) clearInterval(tunnelTimer)
  heartbeatTimer = null
  tunnelTimer = null
}

function restartHeartbeatTimer() {
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = setInterval(() => {
    void heartbeat()
  }, heartbeatIntervalMs)
  heartbeatTimer.unref?.()
}

export async function joinPool(input = {}) {
  if (joining) return joining
  joining = (async () => {
    const url = String(input.url || '').trim().replace(/\/+$/, '')
    const code = String(input.code || '').trim()
    if (!/^https?:\/\//i.test(url)) throw new Error('前端地址要以 http:// 或 https:// 开头')
    if (!code) throw new Error('缺少接入码')

    if (!fs.existsSync(CFG)) ensureConfig()
    if (!fs.existsSync(BIN)) await ensureInstalled()
    if (!(await health())) await start()
    const key = localApiKey()
    if (!key) throw new Error('本机 API Key 还没生成，先点一次启动')

    const res = await fetch(`${url}/api/device/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code,
        apiKey: key,
        name: os.hostname().slice(0, 40) || 'device',
        platform: target() ? `${target().os}/${target().arch}` : process.platform,
        version: PLUGIN_VERSION,
      }),
      signal: AbortSignal.timeout(30000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.device_id) throw new Error(data.error || `接入失败 HTTP ${res.status}`)

    writePool({
      url,
      deviceId: data.device_id,
      deviceSecret: data.device_secret,
      tunnelToken: data.tunnel_token,
      hostname: data.hostname || '',
      joinedAt: Date.now(),
      lastHeartbeat: 0,
      lastError: '',
    })
    tunnelNextTry = 0
    tunnelAttemptFails = 0
    heartbeatFails = 0
    startPoolTimers()
    await heartbeat({ start: false })
    void checkTunnel().catch((error) => logTunnel(`join background start failed: ${error?.message || error}`))
    if (poolInfo.status !== '在线') {
      return `设备已登记，隧道后台启动中：${data.hostname || data.device_id}`
    }
    return `已接入设备池：${data.hostname || data.device_id}`
  })()
  try {
    return await joining
  } finally {
    joining = null
  }
}

export function resetPoolLocally(reason) {
  stopPoolTimers()
  void stopTunnel()
  try {
    fs.unlinkSync(POOL)
  } catch {}
  poolInfo = { status: String(reason || '已退出').slice(0, 40), tone: 'warn', hostname: '', lastError: '' }
}

async function leavePool() {
  const pool = readPool()
  stopPoolTimers()
  await stopTunnel()
  if (pool?.deviceId && pool?.deviceSecret && pool?.url) {
    await fetch(`${pool.url}/api/device/leave`, {
      method: 'POST',
      headers: { 'x-device-id': pool.deviceId, 'x-device-secret': pool.deviceSecret },
      signal: AbortSignal.timeout(15000),
    }).catch(() => {})
  }
  try {
    fs.unlinkSync(POOL)
  } catch {}
  poolInfo = { status: '未接入', tone: 'muted', hostname: '', lastError: '' }
  return '已退出设备池'
}

function bootPool() {
  const pool = readPool()
  if (!pool?.deviceId) {
    poolInfo = { status: '未接入', tone: 'muted', hostname: '', lastError: '' }
    return
  }
  startPoolTimers()
  void heartbeat().catch((error) => {
    logTunnel(`boot heartbeat failed: ${error?.message || error}`)
    poolInfo = { status: '接入异常', tone: 'bad', hostname: pool.hostname || '', lastError: human(error) }
  })
}

async function buildState() {
  const snap = await snapshot()
  const cfg = fs.existsSync(CFG) ? readConfig() : {}
  const pool = poolSnapshot()
  const sup = await supStatus()
  return {
    ...snap,
    running: sup ? Boolean(sup.api?.running) : Boolean(await health()),
    installed: fs.existsSync(BIN),
    supervisor: sup ? sup.supervisor : null,
    supervisorOnline: Boolean(sup),
    key: cfg.server_keys?.[0] || '',
    password: readPassword(),
    webPasswordPath: PASS,
    apiPort: API_PORT,
    webPort: WEB_PORT,
    listen: cfg.listen || '',
    log: tailLog(40),
    autoError: lastAutoError,
    version: VERSION,
    time: Date.now(),
    poolStatus: sup?.pool?.status ?? pool.status,
    poolTone: sup?.pool?.tone ?? pool.tone,
    poolHost: sup?.pool?.hostname ?? pool.hostname,
    poolError: sup?.pool?.lastError ?? pool.lastError,
    poolTunnel: sup ? { ok: sup.tunnel?.ready, reason: sup.tunnel?.error || '', at: Date.now() } : (tunnelState.at ? { ok: tunnelState.ok, reason: tunnelState.reason, at: tunnelState.at } : null),
    apiMode: sup?.state?.apiEnabled === false ? '已停用' : '启用',
    tunnelMode: sup?.state?.tunnelEnabled === false ? '已停用' : '启用',
    tunnelStatus: sup?.tunnel ? (sup.tunnel.ready ? '在线' : sup.tunnel.running ? '重连中' : '已停止') : '未接入',
    tunnelConnections: sup?.tunnel?.connections ?? 0,
    tunnelHost: sup?.tunnel?.hostname || '—',
  }
}

async function runAction(action, body = {}) {
  switch (action) {
    case 'start':
    case 'stop':
    case 'restart':
    case 'startAll':
    case 'stopAll':
    case 'restartAll': {
      const target = action.endsWith('All') ? 'all' : 'api'
      const verb = action.startsWith('start') ? 'start' : action.startsWith('stop') ? 'stop' : 'restart'
      desired = verb !== 'stop'
      await startSupervisor()
      const res = await supControl(verb, target)
      if (res.ok) {
        if (verb === 'restart') void autoConfigure().catch(() => {})
        return res.message || (verb === 'stop' ? '已停止' : '已启动')
      }
      if (target === 'all' || target === 'tunnel') return res.message || '守护进程未运行'
      if (verb === 'start') return (await start()) ? '已启动' : '启动失败，看日志'
      if (verb === 'stop') return (await stop()) ? '已停止' : '停止失败'
      const ok = await restart()
      if (ok) void autoConfigure().catch(() => {})
      return ok ? '已重启' : '重启失败，看日志'
    }
    case 'tunnelStart':
    case 'tunnelStop':
    case 'tunnelRestart': {
      const verb = action === 'tunnelStart' ? 'start' : action === 'tunnelStop' ? 'stop' : 'restart'
      await startSupervisor()
      const res = await supControl(verb, 'tunnel')
      return res.message || (res.ok ? '已执行' : '守护进程未运行')
    }
    case 'keepAlive': {
      await startSupervisor()
      const res = await supControl('keepAlive', 'all', { enabled: body.enabled !== false })
      return res.message || '已更新'
    }
    case 'openStatus': {
      const url = `http://127.0.0.1:${SUP_PORT}`
      return { copy: url, link: url, toast: '正在打开状态页' }
    }
    case 'listenLocal':
    case 'listenLan': {
      setListen(action === 'listenLocal' ? '127.0.0.1' : '0.0.0.0')
      desired = true
      await startSupervisor()
      const res = await supControl('restart', 'api')
      if (res.ok) return action === 'listenLocal' ? '已仅本机监听' : '已开局域网'
      await killProcess()
      const ok = await start()
      return ok ? (action === 'listenLocal' ? '已仅本机监听' : '已开局域网') : '切换失败'
    }
    case 'joinPool': {
      const message = await joinPool(body)
      await startSupervisor()
      await supControl('start', 'tunnel')
      return message
    }
    case 'leavePool': {
      const message = await leavePool()
      await supControl('stop', 'tunnel')
      return message
    }
    case 'poolSync': {
      await startSupervisor()
      const res = await supControl('heartbeat')
      return res.ok ? (res.message || '已同步') : poolInfo.status
    }
    case 'autoConfig':
      await autoConfigure(true)
      return autoInfo.status
    case 'reinstall':
      void (async () => {
        busy = true
        try {
          desired = true
          await startSupervisor()
          await supControl('stop', 'api')
          await killProcess()
          await ensureInstalled(true)
          await supControl('start', 'api')
          lastError = ''
          void autoConfigure().catch(() => {})
        } catch (error) {
          lastError = human(error)
        } finally {
          busy = false
        }
      })()
      return '后台重装中…'
    default:
      throw new Error('未知操作')
  }
}

async function api(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const route = url.pathname.replace(/^\/api\/opencode2api/, '').replace(/\/+$/, '') || '/'
  const method = String(req.method ?? 'GET').toUpperCase()
  const send = (status, payload) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(payload))
  }
  const address = req.socket?.remoteAddress ?? ''
  const local = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
  const origin = String(req.headers.origin || '')
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
    return send(403, { error: 'forbidden' })
  }
  try {
    if (method === 'GET' && route === '/state') {
      const state = await buildState()
      if (!local) {
        state.key = ''
        state.password = ''
        state.keyHidden = true
      }
      return send(200, state)
    }
    if (method === 'GET' && route === '/log') {
      return send(200, { log: tailLog(Number(url.searchParams.get('lines')) || 120) })
    }
    if (method === 'POST' && route === '/action') {
      if (!local) return send(403, { error: '仅本机可操作' })
      const body = await readJson(req)
      const toast = await runAction(String(body.action || ''), body)
      return send(200, { ok: true, toast, state: await buildState() })
    }
    return send(404, { error: 'not found' })
  } catch (error) {
    return send(500, { error: human(error) })
  }
}

function setListen(host) {
  const cfg = readConfig()
  cfg.listen = `${host}:${API_PORT}`
  cfg.webui = { ...(cfg.webui || {}), listen: `${host}:${WEB_PORT}` }
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2))
}

function lanAddress() {
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const item of list || []) {
        if (item && item.family === 'IPv4' && !item.internal) return item.address
      }
    }
  } catch {}
  return ''
}

function findFile(dir, filename) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = findFile(full, filename)
      if (nested) return nested
    } else if (entry.name === filename) {
      return full
    }
  }
  return null
}

async function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exit ${code}`))))
  })
}

async function fetchBuffer(url, timeoutMs = DOWNLOAD_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  } finally {
    clearTimeout(timer)
  }
}

async function download(relative, destination) {
  let lastFailure = null
  for (const prefix of MIRRORS) {
    const url = `${prefix}https://github.com/${REPO}/releases/download/v${VERSION}/${relative}`
    try {
      const body = await fetchBuffer(url)
      try {
        const shaBody = await fetchBuffer(`${url}.sha256`)
        const expected = shaBody.toString('utf8').trim().split(/\s+/)[0].toLowerCase()
        const actual = createHash('sha256').update(body).digest('hex')
        if (expected && expected !== actual) throw new Error('sha256 mismatch')
      } catch (error) {
        if (String(error?.message).includes('sha256')) throw error
      }
      await fsp.writeFile(destination, body)
      return
    } catch (error) {
      lastFailure = error
    }
  }
  throw lastFailure || new Error('download failed')
}

async function extract(archive, destination) {
  try {
    await runCommand('tar', ['-xf', archive, '-C', destination])
  } catch (error) {
    if (archive.endsWith('.zip') && IS_WIN) {
      await runCommand('powershell', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath "${archive}" -DestinationPath "${destination}" -Force`,
      ])
    } else {
      throw error
    }
  }
}

async function ensureInstalled(force = false) {
  if (installing) return installing
  installing = (async () => {
    fs.mkdirSync(DATA, { recursive: true })
    if (!force && fs.existsSync(BIN)) return
    const plat = target()
    if (!plat) throw new Error('当前平台暂不支持')
    const relative = `opencode2api_v${VERSION}_${plat.os}_${plat.arch}.${plat.ext}`
    const temp = path.join(DATA, `.install-${Date.now()}`)
    fs.mkdirSync(temp, { recursive: true })
    try {
      const archive = path.join(temp, relative)
      await download(relative, archive)
      await extract(archive, temp)
      const found = findFile(temp, plat.bin)
      if (!found) throw new Error('压缩包里没有找到程序')
      if (fs.existsSync(BIN)) fs.unlinkSync(BIN)
      await fsp.copyFile(found, BIN)
      if (!IS_WIN) fs.chmodSync(BIN, 0o755)
      lastError = ''
    } finally {
      await fsp.rm(temp, { recursive: true, force: true }).catch(() => {})
    }
  })()
  try {
    return await installing
  } finally {
    installing = null
  }
}

function portOpen(port = API_PORT, timeout = 800) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const finish = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeout)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function readPid() {
  try {
    return Number(fs.readFileSync(PID, 'utf8').trim()) || null
  } catch {
    return null
  }
}

function alive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function execLines(command, args, timeout = 3000) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    let out = ''
    let done = false
    let timer
    const finish = (value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value)
    }
    timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(out)
    }, timeout)
    child.stdout?.on('data', (chunk) => { out += chunk })
    child.once('error', () => finish(''))
    child.once('close', () => finish(out))
  })
}

function pidsFromProc(port) {
  const result = []
  try {
    const hex = port.toString(16).toUpperCase().padStart(4, '0')
    const inodes = new Set()
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(1)) {
        const cols = line.trim().split(/\s+/)
        if (cols.length < 10 || cols[3] !== '0A') continue
        if (String(cols[1] || '').split(':')[1]?.toUpperCase() !== hex) continue
        inodes.add(cols[9])
      }
    }
    if (!inodes.size) return result
    for (const dir of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(dir)) continue
      try {
        for (const fd of fs.readdirSync(`/proc/${dir}/fd`)) {
          let link = ''
          try { link = fs.readlinkSync(`/proc/${dir}/fd/${fd}`) } catch {}
          const match = /^socket:\[(\d+)\]$/.exec(link)
          if (match && inodes.has(match[1])) {
            result.push(Number(dir))
            break
          }
        }
      } catch {}
    }
  } catch {}
  return result
}

async function listenerPids(port) {
  const found = new Set()
  if (IS_WIN) {
    const text = await execLines('netstat', ['-ano', '-p', 'tcp'])
    for (const line of text.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/)
      if (cols.length < 5 || cols[3] !== 'LISTENING') continue
      if (!String(cols[1] || '').endsWith(`:${port}`)) continue
      const pid = Number(cols[4])
      if (pid) found.add(pid)
    }
  } else {
    const lsof = await execLines('lsof', ['-tiTCP:' + port, '-sTCP:LISTEN'])
    for (const line of lsof.split(/\r?\n/)) {
      const pid = Number(line.trim())
      if (pid) found.add(pid)
    }
    if (!found.size) {
      const ss = await execLines('ss', ['-ltnp'])
      for (const line of ss.split(/\r?\n/)) {
        if (!new RegExp(`:${port}\\b`).test(line)) continue
        for (const match of line.matchAll(/pid=(\d+)/g)) found.add(Number(match[1]))
      }
    }
    if (!found.size) {
      const netstat = await execLines('netstat', ['-ltnp'])
      for (const line of netstat.split(/\r?\n/)) {
        if (!/LISTEN/.test(line) || !new RegExp(`:${port}\\b`).test(line)) continue
        const last = line.trim().split(/\s+/).pop() || ''
        const pid = Number((last.match(/^(\d+)\//) || last.match(/^(\d+)$/) || [])[1])
        if (pid) found.add(pid)
      }
    }
    if (!found.size) {
      const fuser = await execLines('fuser', ['-n', 'tcp', String(port)])
      for (const token of fuser.split(/\s+/)) {
        const pid = Number(token.trim())
        if (pid) found.add(pid)
      }
    }
    if (!found.size) for (const pid of pidsFromProc(port)) found.add(pid)
  }
  found.delete(process.pid)
  return [...found]
}

async function terminatePid(pid) {
  if (!pid || pid === process.pid) return
  if (IS_WIN) {
    await execLines('taskkill', ['/PID', String(pid), '/T', '/F'])
  } else {
    try { process.kill(pid, 'SIGTERM') } catch {}
    for (let i = 0; i < 12 && alive(pid); i++) await sleep(250)
    if (alive(pid)) {
      try { process.kill(pid, 'SIGKILL') } catch {}
    }
  }
}

function writePid(pid) {
  try {
    fs.writeFileSync(PID, String(pid))
  } catch {}
}

async function health() {
  try {
    const res = await fetch(`http://127.0.0.1:${API_PORT}/healthz`, { signal: AbortSignal.timeout(1500) })
    if (!res.ok) return null
    const body = await res.json()
    return body && (body.status === 'ok' || body.ready === true || body.models) ? body : null
  } catch {
    return null
  }
}

async function start() {
  if (!fs.existsSync(BIN)) await ensureInstalled()
  ensureConfig()
  if (await health()) {
    const owners = await listenerPids(API_PORT)
    if (owners.length === 1) writePid(owners[0])
    return true
  }
  if ((await portOpen()) || (await portOpen(WEB_PORT))) await killProcess()
  const fd = fs.openSync(LOG, 'a')
  let child
  try {
    child = spawn(BIN, ['-config', CFG], { cwd: DATA, detached: true, stdio: ['ignore', fd, fd], windowsHide: true })
  } finally {
    fs.closeSync(fd)
  }
  child.once('error', () => {})
  child.unref()
  writePid(child.pid)
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    if (await health()) {
      const owners = await listenerPids(API_PORT)
      if (owners.length === 1) writePid(owners[0])
      return true
    }
    if (i > 3 && !alive(child.pid)) break
  }
  return Boolean(await health())
}

async function killProcess() {
  const targets = new Set()
  const pid = readPid()
  if (pid) targets.add(pid)
  for (const port of [API_PORT, WEB_PORT]) {
    for (const owner of await listenerPids(port)) targets.add(owner)
  }
  for (const target of targets) await terminatePid(target)
  try {
    fs.unlinkSync(PID)
  } catch {}
  for (let i = 0; i < 20; i++) {
    if (!(await portOpen()) && !(await portOpen(WEB_PORT))) return true
    await sleep(250)
  }
  return !(await portOpen()) && !(await portOpen(WEB_PORT))
}

async function stop() {
  desired = false
  return killProcess()
}

async function restart() {
  desired = true
  await killProcess()
  return start()
}

async function boot() {
  if (!desired) return
  try {
    await ensureInstalled()
    await start()
    lastError = ''
    void autoConfigure().catch(() => {})
  } catch (error) {
    lastError = human(error)
  }
}

function supervisorUrl(suffix) {
  return `http://127.0.0.1:${SUP_PORT}${suffix}`
}

async function supStatus() {
  try {
    const res = await fetch(supervisorUrl('/status'), { signal: AbortSignal.timeout(2500) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

async function supControl(action, target = 'all', extra = {}) {
  try {
    const res = await fetch(supervisorUrl('/control'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, target, ...extra }),
      signal: AbortSignal.timeout(40000),
    })
    if (!res.ok) return { ok: false, message: '守护进程响应失败' }
    return await res.json()
  } catch {
    return { ok: false, message: '守护进程未运行' }
  }
}

async function supervisorRunning() {
  const pid = Number(fs.existsSync(SUP_PID) ? fs.readFileSync(SUP_PID, 'utf8').trim() : 0)
  if (!pid || !alive(pid)) return false
  const name = await processName(pid)
  return Boolean(name) && name.includes('node')
}

async function startSupervisor() {
  if (await supStatus()) return true
  fs.mkdirSync(DATA, { recursive: true })
  let child
  try {
    child = spawn(process.execPath, [SUPERVISOR_SCRIPT], {
      cwd: DATA,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, DSH_HOME: HOME },
    })
  } catch (error) {
    lastError = human(error)
    return false
  }
  child.once('error', () => {})
  child.unref()
  for (let i = 0; i < 20; i++) {
    await sleep(250)
    const status = await supStatus()
    if (status?.ok) return true
  }
  return false
}

async function snapshot() {
  const body = await health()
  const sup = await supStatus()
  const installed = sup ? Boolean(sup.api?.installed) : fs.existsSync(BIN)
  const running = sup ? Boolean(sup.api?.running) : Boolean(body)
  let state = '未安装'
  let tone = 'bad'
  if (IS_CHECK) {
    state = '未安装'
    tone = 'muted'
  } else if (busy) {
    state = '处理中…'
    tone = 'warn'
  } else if (running) {
    state = '运行中'
    tone = 'good'
  } else if (installed) {
    state = '已停止'
    tone = 'warn'
  }
  const models = body?.models?.total ?? body?.models ?? sup?.api?.models ?? '—'
  const plat = target()
  const cfg = readConfig()
  const lan = lanAddress()
  const tunnel = sup?.tunnel
  const pool = sup?.pool
  return {
    state,
    tone,
    baseUrl: `http://127.0.0.1:${API_PORT}/v1`,
    webUrl: `http://127.0.0.1:${WEB_PORT}`,
    lanUrl: lan ? `http://${lan}:${API_PORT}/v1` : '—',
    listenMode: String(cfg.listen || '').startsWith('0.0.0.0') ? '局域网' : '仅本机',
    models: String(models),
    platform: plat ? `${plat.os}/${plat.arch}` : '不支持',
    provider: autoInfo.status,
    providerTone: autoInfo.tone,
    supervisor: sup ? '守护运行中' : '守护未运行',
    supervisorTone: sup ? 'good' : 'warn',
    supervisorUrl: `http://127.0.0.1:${SUP_PORT}`,
    apiMode: sup?.state?.apiEnabled === false ? '已停用' : '启用',
    tunnelMode: sup?.state?.tunnelEnabled === false ? '已停用' : '启用',
    tunnelStatus: tunnel ? (tunnel.ready ? '在线' : tunnel.running ? '重连中' : '已停止') : '未接入',
    tunnelTone: tunnel ? (tunnel.ready ? 'good' : tunnel.running ? 'warn' : 'bad') : 'muted',
    tunnelHost: tunnel?.hostname || '—',
    tunnelConnections: String(tunnel?.connections ?? 0),
    poolStatus: pool?.status || '未接入',
    poolTone: pool?.tone || 'muted',
    poolHost: pool?.hostname || '—',
    note: lastAutoError || lastError || '后台可改密码与监听地址；重装会重新下载程序',
    noteTone: lastAutoError || lastError ? 'warn' : 'info',
  }
}

function pendingWork(label, work) {
  return {
    pending: { label, timeoutMs: 50000 },
    result: async () => {
      busy = true
      try {
        return await work()
      } catch (error) {
        lastError = human(error)
        return { toast: '操作失败' }
      } finally {
        busy = false
      }
    },
  }
}

function registerUi(ctx) {
  const go = ctx.dshGo
  if (!go || typeof go.panel !== 'function' || typeof go.strip !== 'function') return
  ctx.dshGo.panel('gateway', {
    view: () => ({
      type: 'stack',
      title: '本地免费 API',
      children: [
        { type: 'metric', label: '状态', value: { $: 'data.state' }, tone: { $: 'data.tone' } },
        {
          type: 'keyValue',
          items: [
            { label: 'API', value: { $: 'data.baseUrl' } },
            { label: '后台', value: { $: 'data.webUrl' } },
            { label: '监听', value: { $: 'data.listenMode' } },
            { label: '局域网', value: { $: 'data.lanUrl' } },
            { label: '模型', value: { $: 'data.models' } },
            { label: '模型商', value: { $: 'data.provider' }, tone: { $: 'data.providerTone' } },
            { label: '守护', value: { $: 'data.supervisor' }, tone: { $: 'data.supervisorTone' } },
            { label: '隧道', value: { $: 'data.tunnelStatus' }, tone: { $: 'data.tunnelTone' } },
            { label: '隧道域名', value: { $: 'data.tunnelHost' } },
            { label: '隧道连接', value: { $: 'data.tunnelConnections' } },
            { label: '设备池', value: { $: 'data.poolStatus' }, tone: { $: 'data.poolTone' } },
            { label: '池地址', value: { $: 'data.poolHost' } },
            { label: '平台', value: { $: 'data.platform' } },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: '启动全部', action: 'startAll', style: 'primary' },
            { label: '停止全部', action: 'stopAll' },
            { label: '重启全部', action: 'restartAll' },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: '启动API', action: 'start' },
            { label: '停止API', action: 'stop' },
            { label: '重启API', action: 'restart' },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: '启动隧道', action: 'tunnelStart', style: 'primary' },
            { label: '停止隧道', action: 'tunnelStop' },
            { label: '重启隧道', action: 'tunnelRestart' },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: '仅本机', action: 'listenLocal' },
            { label: '开局域网', action: 'listenLan' },
            { label: '自动重启', action: 'toggleKeepAlive' },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: '复制地址', action: 'copyBase' },
            { label: '复制Key', action: 'copyKey' },
            { label: '自动配置', action: 'autoConfig' },
            { label: '重装', action: 'reinstall' },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: '退出设备池', action: 'leavePool' },
            { label: '立即心跳', action: 'poolSync' },
            { label: '状态页', action: 'openStatus' },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: '打开后台', action: 'openWeb' },
            { label: '查看日志', action: 'viewLog' },
            { label: '项目主页', action: 'openHome' },
          ],
        },
        { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.noteTone' } },
      ],
    }),
    data: (scope, emit) => {
      if (IS_CHECK) {
        emit({
          state: '未安装',
          tone: 'info',
          baseUrl: `http://127.0.0.1:${API_PORT}/v1`,
          webUrl: `http://127.0.0.1:${WEB_PORT}`,
          lanUrl: '—',
          listenMode: '局域网',
          models: '—',
          platform: target() ? `${target().os}/${target().arch}` : '不支持',
          provider: '检查模式',
          providerTone: 'info',
          supervisor: '检查模式',
          supervisorTone: 'info',
          supervisorUrl: '',
          apiMode: '—',
          tunnelMode: '—',
          tunnelStatus: '—',
          tunnelTone: 'muted',
          tunnelHost: '—',
          tunnelConnections: '—',
          poolStatus: '—',
          poolTone: 'muted',
          poolHost: '—',
          note: '检查模式',
          noteTone: 'info',
        })
        return () => {}
      }
      let closed = false
      const tick = async () => {
        try {
          const data = await snapshot()
          if (!closed) emit(data)
        } catch {}
      }
      void tick()
      const timer = setInterval(tick, 5000)
      return () => {
        closed = true
        clearInterval(timer)
      }
    },
    actions: {
      start: () =>
        pendingWork('正在启动', async () => {
          desired = true
          await startSupervisor()
          const res = await supControl('start', 'api')
          if (res.ok) return { toast: res.message || '已启动' }
          const ok = await start()
          return { toast: ok ? '已启动' : '启动失败，看日志' }
        }),
      stop: () =>
        pendingWork('正在停止', async () => {
          await startSupervisor()
          const res = await supControl('stop', 'api')
          if (res.ok) return { toast: res.message || '已停止' }
          const ok = await stop()
          return { toast: ok ? '已停止' : '停止失败' }
        }),
      restart: () =>
        pendingWork('正在重启', async () => {
          await startSupervisor()
          const res = await supControl('restart', 'api')
          if (res.ok) {
            void autoConfigure().catch(() => {})
            return { toast: res.message || '已重启' }
          }
          const ok = await restart()
          return { toast: ok ? '已重启' : '重启失败' }
        }),
      startAll: () =>
        pendingWork('正在启动', async () => {
          await startSupervisor()
          const res = await supControl('start', 'all')
          return { toast: res.ok ? (res.message || '已启动') : (res.message || '启动失败') }
        }),
      stopAll: () =>
        pendingWork('正在停止', async () => {
          await startSupervisor()
          const res = await supControl('stop', 'all')
          return { toast: res.ok ? (res.message || '已停止') : (res.message || '停止失败') }
        }),
      restartAll: () =>
        pendingWork('正在重启', async () => {
          await startSupervisor()
          const res = await supControl('restart', 'all')
          return { toast: res.ok ? (res.message || '已重启') : (res.message || '重启失败') }
        }),
      tunnelStart: () =>
        pendingWork('正在启动隧道', async () => {
          await startSupervisor()
          const res = await supControl('start', 'tunnel')
          return { toast: res.ok ? (res.message || '隧道已启动') : (res.message || '隧道启动失败') }
        }),
      tunnelStop: () =>
        pendingWork('正在停止隧道', async () => {
          await startSupervisor()
          const res = await supControl('stop', 'tunnel')
          return { toast: res.ok ? (res.message || '隧道已停止') : (res.message || '停止失败') }
        }),
      tunnelRestart: () =>
        pendingWork('正在重启隧道', async () => {
          await startSupervisor()
          const res = await supControl('restart', 'tunnel')
          return { toast: res.ok ? (res.message || '隧道已重启') : (res.message || '重启失败') }
        }),
      toggleKeepAlive: () =>
        pendingWork('正在切换', async () => {
          const sup = await supStatus()
          const enabled = sup ? sup.state?.keepAlive === false : true
          await startSupervisor()
          const res = await supControl('keepAlive', 'all', { enabled })
          return { toast: res.ok ? (enabled ? '已开启自动重启' : '已关闭自动重启') : (res.message || '操作失败') }
        }),
      openStatus: () => {
        const url = `http://127.0.0.1:${SUP_PORT}`
        return { copy: url, link: url, toast: '正在打开状态页' }
      },
      listenLocal: () =>
        pendingWork('正在切换', async () => {
          setListen('127.0.0.1')
          desired = true
          await startSupervisor()
          const res = await supControl('restart', 'api')
          if (res.ok) return { toast: '已仅本机监听' }
          await killProcess()
          const ok = await start()
          return { toast: ok ? '已仅本机监听' : '切换失败' }
        }),
      listenLan: () =>
        pendingWork('正在切换', async () => {
          setListen('0.0.0.0')
          desired = true
          await startSupervisor()
          const res = await supControl('restart', 'api')
          if (res.ok) return { toast: '已开局域网' }
          await killProcess()
          const ok = await start()
          return { toast: ok ? '已开局域网' : '切换失败' }
        }),
      copyBase: () => {
        const lan = lanAddress()
        const lanLine = lan ? `\n局域网：http://${lan}:${API_PORT}/v1` : ''
        return {
          copy: `本机：http://127.0.0.1:${API_PORT}/v1${lanLine}`,
          toast: 'API 地址已复制',
        }
      },
      copyKey: () => {
        const cfg = readConfig()
        return {
          copy: cfg.server_keys?.[0] || '（无 Key）',
          toast: 'API Key 已复制',
        }
      },
      reinstall: () => {
        void (async () => {
          busy = true
          try {
            desired = true
            await startSupervisor()
            await supControl('stop', 'api')
            await killProcess()
            await ensureInstalled(true)
            await supControl('start', 'api')
            lastError = ''
          } catch (error) {
            lastError = human(error)
          } finally {
            busy = false
          }
        })()
        return { toast: '后台重装中…' }
      },
      openWeb: () => {
        const url = `http://127.0.0.1:${WEB_PORT}`
        const effect = { copy: url, toast: '后台地址已复制，请粘贴到浏览器打开' }
        if (/^https:\/\//i.test(url)) {
          effect.link = url
          effect.toast = '正在打开后台'
        }
        return effect
      },
      viewLog: () => ({
        copy: tailLog(40) || '（暂无日志）',
        toast: '日志已复制',
      }),
      openHome: () => ({
        copy: 'https://github.com/king-andthe-nice/dsh-plugin-opencode2api',
        link: 'https://github.com/king-andthe-nice/dsh-plugin-opencode2api',
        toast: '项目地址已复制',
      }),
      autoConfig: () =>
        pendingWork('正在配置', async () => {
          await autoConfigure(true)
          return { toast: autoInfo.tone === 'good' ? '模型商已配置' : autoInfo.status }
        }),
      leavePool: () =>
        pendingWork('正在退出', async () => {
          const message = await leavePool()
          await supControl('stop', 'tunnel')
          return { toast: message }
        }),
      poolSync: () =>
        pendingWork('正在同步', async () => {
          await startSupervisor()
          const res = await supControl('heartbeat')
          if (res.ok) return { toast: res.message || '已同步' }
          await heartbeat()
          return { toast: poolInfo.status }
        }),
    },
  })

  ctx.dshGo.strip('status', (scope, emit) => {
    if (IS_CHECK) {
      emit({ text: '本地 API', icon: 'server' })
      return () => {}
    }
    let closed = false
    const tick = async () => {
      try {
        const body = await health()
        const text = body ? '本地API 运行中' : fs.existsSync(BIN) ? '本地API 已停止' : '本地API 未安装'
        if (!closed) emit({ text, icon: 'server', tone: body ? 'good' : 'warn' })
      } catch {}
    }
    void tick()
    const timer = setInterval(tick, 8000)
    return () => {
      closed = true
      clearInterval(timer)
    }
  })
}

export function apply(ctx) {
  runtime = ctx
  if (!IS_CHECK) {
    ctx.effect(() => {
      const bootTimer = setTimeout(() => {
        void startSupervisor()
      }, 1000)
      const configTimer = setTimeout(() => {
        void autoConfigure().catch(() => {})
      }, 5000)
      const watchdog = setInterval(() => {
        void startSupervisor()
      }, 30000)
      return () => {
        clearTimeout(bootTimer)
        clearTimeout(configTimer)
        clearInterval(watchdog)
      }
    }, 'opencode2api supervisor')
  }
  ctx.inject(['dshGo'], (scoped) => {
    try {
      registerUi(scoped)
    } catch (error) {
      console.warn('[opencode2api] dshGo panel unavailable:', error?.message || error)
    }
  })
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(
      () => scoped.webServer.register({ kind: 'prefix', path: '/api/opencode2api', handler: api }),
      'opencode2api: web api',
    )
  })
}
