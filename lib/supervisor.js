// Standalone supervisor for opencode2api + cloudflared.
// Runs detached from DSH/dsh-go so the two services keep running after the
// app/plugin exits. Exposes a tiny localhost control + status API.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'

const VERSION = process.env.OPENCODE2API_VERSION || '1.5.1'
const REPO = 'jasonxu114514/opencode2api'
const IS_WIN = process.platform === 'win32'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DATA = path.join(HOME, 'dsh-go', 'opencode2api')
const API_PORT = Number(process.env.OPENCODE2API_PORT || 8080)
const WEB_PORT = API_PORT + 1
const CONTROL_PORT = Number(process.env.OCP_SUPERVISOR_PORT || 20242)
const METRICS_PORT = Number(process.env.OCP_TUNNEL_METRICS_PORT || 20241)
const DOWNLOAD_TIMEOUT_MS = Number(process.env.OCP_DOWNLOAD_TIMEOUT_MS || 45_000)

const BIN = path.join(DATA, IS_WIN ? 'opencode2api.exe' : 'opencode2api')
const CFG = path.join(DATA, 'config.json')
const PID = path.join(DATA, 'opencode2api.pid')
const LOG = path.join(DATA, 'opencode2api.log')
const POOL = path.join(DATA, 'pool.json')
const STATE = path.join(DATA, 'supervisor.json')
const SUP_PID = path.join(DATA, 'supervisor.pid')
const CLOUDFLARED = path.join(DATA, IS_WIN ? 'cloudflared.exe' : 'cloudflared')
const TUNNEL_LOG = path.join(DATA, 'cloudflared.log')
const TUNNEL_PID = path.join(DATA, 'cloudflared.pid')

const MIRRORS = [
  '',
  'https://gh-proxy.com/',
  'https://ghproxy.net/',
  'https://ghfast.top/',
  'https://github.moeyy.xyz/',
  'https://mirror.ghproxy.com/',
]

const ver = (() => {
  try {
    return String(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '1.4.0')
  } catch {
    return '1.4.0'
  }
})()

let startedAt = Date.now()
let stopping = false
let lastError = ''
let lastTunnelError = ''
let tunnelReadyCache = { ok: false, at: 0, connections: 0, known: false }
let heartbeatFails = 0
let tunnelDownStreak = 0

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => Date.now()

function human(error) {
  const m = String(error?.message ?? error ?? '')
  if (m.includes('ENOEXEC') || m.includes('ENOENT')) return '程序无法在当前平台运行'
  if (m.includes('EACCES')) return '程序没有执行权限'
  if (/HTTP \d+/.test(m) || m.includes('fetch')) return '网络请求失败'
  return m.slice(0, 80) || '操作失败'
}

function logLine(file, message) {
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} [supervisor] ${message}\n`)
  } catch {}
}

function trapLog(message) {
  logLine(TUNNEL_LOG, message)
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 })
  } catch {}
}

function loadState() {
  const s = readJson(STATE, {}) || {}
  return {
    apiEnabled: s.apiEnabled !== false,
    tunnelEnabled: s.tunnelEnabled !== false,
    keepAlive: s.keepAlive !== false,
    mode: s.mode === 'manual' ? 'manual' : 'auto',
    updatedAt: Number(s.updatedAt) || 0,
  }
}

function saveState(patch = {}) {
  const next = { ...loadState(), ...patch, updatedAt: now() }
  writeJson(STATE, next)
  return next
}

function readPool() {
  return readJson(POOL, null)
}

function writePool(data) {
  writeJson(POOL, data)
}

function readPid(file) {
  try {
    return Number(fs.readFileSync(file, 'utf8').trim()) || 0
  } catch {
    return 0
  }
}

function writePid(file, pid) {
  try {
    fs.writeFileSync(file, String(pid))
  } catch {}
}

function unlink(file) {
  try {
    fs.unlinkSync(file)
  } catch {}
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

function execLines(command, args, timeout = 4000) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    let out = ''
    let done = false
    let timer
    const finish = (v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(v)
    }
    timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(out)
    }, timeout)
    child.stdout?.on('data', (c) => { out += c })
    child.once('error', () => finish(''))
    child.once('close', () => finish(out))
  })
}

async function processName(pid) {
  if (!pid) return ''
  if (process.platform === 'linux') {
    try {
      return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim().toLowerCase()
    } catch {}
  }
  const out = await execLines('ps', ['-p', String(pid), '-o', 'comm='], 3000)
  return out.trim().toLowerCase()
}

async function pidIsCloudflared(pid) {
  if (!pid || !alive(pid)) return false
  const name = await processName(pid)
  return Boolean(name) && name.includes('cloudflared')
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
          const m = /^socket:\[(\d+)\]$/.exec(link)
          if (m && inodes.has(m[1])) {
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
        for (const m of line.matchAll(/pid=(\d+)/g)) found.add(Number(m[1]))
      }
    }
    if (!found.size) for (const pid of pidsFromProc(port)) found.add(pid)
  }
  found.delete(process.pid)
  return [...found]
}

function portOpen(port = API_PORT, timeout = 800) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const finish = (v) => {
      socket.destroy()
      resolve(v)
    }
    socket.setTimeout(timeout)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

async function terminatePid(pid) {
  if (!pid || pid === process.pid) return
  if (IS_WIN) {
    await execLines('taskkill', ['/PID', String(pid), '/T', '/F'])
    return
  }
  try { process.kill(pid, 'SIGTERM') } catch {}
  for (let i = 0; i < 12 && alive(pid); i++) await sleep(250)
  if (alive(pid)) {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

// ---------- opencode2api ----------
async function apiHealth() {
  try {
    const res = await fetch(`http://127.0.0.1:${API_PORT}/healthz`, { signal: AbortSignal.timeout(1800) })
    if (!res.ok) return null
    const body = await res.json()
    return body && (body.status === 'ok' || body.ready === true || body.models) ? body : null
  } catch {
    return null
  }
}

function findFile(dir, filename) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      const nested = findFile(full, filename)
      if (nested) return nested
    } else if (e.name === filename) return full
  }
  return null
}

async function downloadFile(url, destination) {
  let last = null
  for (const prefix of MIRRORS) {
    try {
      const res = await fetch(`${prefix}${url}`, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = Buffer.from(await res.arrayBuffer())
      if (body.length < 1024) throw new Error('下载内容过小')
      await fsp.writeFile(destination, body)
      return
    } catch (e) {
      last = e
    }
  }
  throw last || new Error('下载失败')
}

function randomKey(length) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i++) out += chars[bytes[i] % chars.length]
  return out
}

function ensureConfig() {
  if (fs.existsSync(CFG)) return
  fs.mkdirSync(DATA, { recursive: true })
  const cfg = {
    listen: `0.0.0.0:${API_PORT}`,
    server_keys: [randomKey(32)],
    zen_keys: [],
    go_keys: [],
    anonymous: true,
    warp: { enabled: false, pool_size: 2, stack: 'ipv6', source_ipv6: '' },
    proxies: ['direct'],
    upstream: {
      zen: 'https://opencode.ai/zen',
      go: 'https://opencode.ai/zen/go',
      anonymous: 'https://opencode.ai/inference',
    },
    webui: { enabled: true, listen: `0.0.0.0:${WEB_PORT}`, username: 'admin', password: randomKey(14) },
    prefer: 'go',
  }
  writeJson(CFG, cfg)
}

async function ensureApiInstalled() {
  if (fs.existsSync(BIN)) return
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null
  if (!arch) throw new Error('当前平台暂不支持')
  const osName = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'
  const ext = osName === 'windows' ? 'zip' : 'tar.gz'
  const binName = osName === 'windows' ? 'opencode2api.exe' : 'opencode2api'
  const relative = `opencode2api_v${VERSION}_${osName}_${arch}.${ext}`
  const temp = path.join(DATA, `.install-${now()}`)
  fs.mkdirSync(temp, { recursive: true })
  try {
    const archive = path.join(temp, relative)
    await downloadFile(`https://github.com/${REPO}/releases/download/v${VERSION}/${relative}`, archive)
    try {
      await execLines('tar', ['-xf', archive, '-C', temp], 60_000)
    } catch (e) {
      if (ext === 'zip' && IS_WIN) {
        await execLines('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath "${archive}" -DestinationPath "${temp}" -Force`], 60_000)
      } else throw e
    }
    const found = findFile(temp, binName)
    if (!found) throw new Error('压缩包里没有找到程序')
    await fsp.copyFile(found, BIN)
    if (!IS_WIN) fs.chmodSync(BIN, 0o755)
  } finally {
    await fsp.rm(temp, { recursive: true, force: true }).catch(() => {})
  }
}

async function startApi() {
  await ensureApiInstalled()
  ensureConfig()
  if (await apiHealth()) {
    const owners = await listenerPids(API_PORT)
    if (owners.length === 1) writePid(PID, owners[0])
    return true
  }
  if ((await portOpen(API_PORT)) || (await portOpen(WEB_PORT))) {
    for (const port of [API_PORT, WEB_PORT]) {
      for (const owner of await listenerPids(port)) await terminatePid(owner)
    }
  }
  let fd
  try {
    fd = fs.openSync(LOG, 'a')
  } catch {
    fd = null
  }
  let child
  try {
    child = spawn(BIN, ['-config', CFG], {
      cwd: DATA,
      detached: true,
      stdio: fd === null ? 'ignore' : ['ignore', fd, fd],
      windowsHide: true,
    })
  } finally {
    if (fd !== null) try { fs.closeSync(fd) } catch {}
  }
  child.once('error', (e) => logLine(LOG, `api spawn error: ${e?.message || e}`))
  child.unref()
  if (child.pid) writePid(PID, child.pid)
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    if (await apiHealth()) {
      const owners = await listenerPids(API_PORT)
      if (owners.length === 1) writePid(PID, owners[0])
      return true
    }
    if (i > 3 && child.pid && !alive(child.pid)) break
  }
  return Boolean(await apiHealth())
}

async function stopApi() {
  const targets = new Set()
  const pid = readPid(PID)
  if (pid) targets.add(pid)
  for (const port of [API_PORT, WEB_PORT]) {
    for (const owner of await listenerPids(port)) targets.add(owner)
  }
  for (const t of targets) await terminatePid(t)
  unlink(PID)
  for (let i = 0; i < 20; i++) {
    if (!(await portOpen(API_PORT)) && !(await portOpen(WEB_PORT))) return true
    await sleep(250)
  }
  return !(await portOpen(API_PORT)) && !(await portOpen(WEB_PORT))
}

// ---------- cloudflared ----------
function expectedMagicOk(buf) {
  if (!buf || buf.length < 1024) return false
  if (process.platform === 'win32') return buf[0] === 0x4d && buf[1] === 0x5a
  if (process.platform === 'darwin') return true
  return buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46
}

function fileMagicOk(file) {
  try {
    if (!fs.existsSync(file)) return false
    if (fs.statSync(file).size < 1024 * 1024) return false
    const fd = fs.openSync(file, 'r')
    const head = Buffer.alloc(1024)
    try { fs.readSync(fd, head, 0, 1024, 0) } finally { fs.closeSync(fd) }
    return expectedMagicOk(head)
  } catch {
    return false
  }
}

async function binaryRuns(file) {
  if (!fileMagicOk(file)) return false
  const out = await execLines(file, ['--version'], 8000)
  return /cloudflared version/i.test(out)
}

function cloudflaredTarget() {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null
  if (!arch) throw new Error('当前 CPU 架构不支持 cloudflared')
  if (process.platform === 'win32') return { file: `cloudflared-windows-${arch}.exe`, archive: false }
  if (process.platform === 'darwin') return { file: `cloudflared-darwin-${arch}.tgz`, archive: true }
  return { file: `cloudflared-linux-${arch}`, archive: false }
}

let cloudflaredInstall = null

function existingBinaryOk(file) {
  if (!fileMagicOk(file)) return false
  try {
    return fs.statSync(file).size >= 10 * 1024 * 1024
  } catch {
    return false
  }
}

function promoteStaged() {
  let entries
  try {
    entries = fs.readdirSync(DATA)
  } catch {
    return false
  }
  for (const name of entries) {
    if (!name.startsWith('cloudflared.new')) continue
    const file = path.join(DATA, name)
    if (!existingBinaryOk(file)) continue
    try {
      fs.renameSync(file, CLOUDFLARED)
      if (!IS_WIN) fs.chmodSync(CLOUDFLARED, 0o755)
      trapLog(`promoted staged cloudflared ${name}`)
      return true
    } catch {}
  }
  return false
}

async function ensureCloudflared() {
  if (existingBinaryOk(CLOUDFLARED)) return true
  if (promoteStaged()) return true
  if (cloudflaredInstall) return cloudflaredInstall
  cloudflaredInstall = (async () => {
    if (existingBinaryOk(CLOUDFLARED)) return true
    trapLog(`ensureCloudflared miss bin=${CLOUDFLARED} exists=${fs.existsSync(CLOUDFLARED)} size=${(() => { try { return fs.statSync(CLOUDFLARED).size } catch { return -1 } })()}`)
    const t = cloudflaredTarget()
    const urls = []
    if (process.env.OCP_CLOUDFLARED_URL) urls.push(process.env.OCP_CLOUDFLARED_URL)
    for (const prefix of MIRRORS) {
      urls.push(`${prefix}https://github.com/cloudflare/cloudflared/releases/latest/download/${t.file}`)
    }
    for (const url of urls) {
      let temp = null
      let staged = null
      try {
        const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const body = Buffer.from(await res.arrayBuffer())
        if (!expectedMagicOk(body) || body.length < 10 * 1024 * 1024) throw new Error(`不是可执行文件（${body.length} 字节）`)
        staged = path.join(DATA, `cloudflared.new.${process.pid}.${now()}`)
        if (t.archive) {
          temp = path.join(DATA, `.cf-${process.pid}-${now()}`)
          fs.mkdirSync(temp, { recursive: true })
          const archive = path.join(temp, t.file)
          await fsp.writeFile(archive, body)
          await execLines('tar', ['-xf', archive, '-C', temp], 60_000)
          const found = findFile(temp, 'cloudflared')
          if (!found || !existingBinaryOk(found)) throw new Error('解压出的 cloudflared 不可用')
          fs.copyFileSync(found, staged)
        } else {
          await fsp.writeFile(staged, body)
        }
        if (!IS_WIN) fs.chmodSync(staged, 0o755)
        if (!existingBinaryOk(staged)) throw new Error('下载的 cloudflared 校验失败')
        fs.renameSync(staged, CLOUDFLARED)
        if (!IS_WIN) fs.chmodSync(CLOUDFLARED, 0o755)
        trapLog(`cloudflared installed bytes=${body.length} from=${url}`)
        return true
      } catch (e) {
        lastTunnelError = human(e)
        trapLog(`cloudflared install failed from=${url}: ${e?.message || e}`)
        if (staged) {
          try { fs.unlinkSync(staged) } catch {}
        }
      } finally {
        if (temp) await fsp.rm(temp, { recursive: true, force: true }).catch(() => {})
      }
    }
    return false
  })()
  try {
    return await cloudflaredInstall
  } finally {
    cloudflaredInstall = null
  }
}

function tunnelArgs(token) {
  return [
    'tunnel',
    '--no-autoupdate',
    '--protocol', 'http2',
    '--edge-ip-version', '4',
    '--metrics', `127.0.0.1:${METRICS_PORT}`,
    'run', '--token', token,
  ]
}

async function tunnelReady() {
  try {
    const res = await fetch(`http://127.0.0.1:${METRICS_PORT}/ready`, { signal: AbortSignal.timeout(2500) })
    if (!res.ok) return { known: true, ok: false, connections: 0 }
    const body = await res.json().catch(() => null)
    const conn = Number(body?.readyConnections) || 0
    return { known: true, ok: conn > 0, connections: conn }
  } catch {
    return { known: false, ok: false, connections: 0 }
  }
}

function tunnelRunning() {
  const pid = readPid(TUNNEL_PID)
  return Boolean(pid && alive(pid))
}

async function tunnelRunningVerified() {
  return await pidIsCloudflared(readPid(TUNNEL_PID))
}

async function startTunnel() {
  const pool = readPool()
  if (!pool?.tunnelToken) return false
  if (await tunnelRunningVerified()) return true
  if (tunnelRunning()) unlink(TUNNEL_PID)
  if (!(await ensureCloudflared())) {
    lastTunnelError = lastTunnelError || 'cloudflared 安装失败'
    return false
  }
  let fd = null
  try { fd = fs.openSync(TUNNEL_LOG, 'a') } catch {}
  let child
  try {
    child = spawn(CLOUDFLARED, tunnelArgs(pool.tunnelToken), {
      stdio: fd === null ? 'ignore' : ['ignore', fd, fd],
      detached: true,
      windowsHide: true,
    })
  } finally {
    if (fd !== null) try { fs.closeSync(fd) } catch {}
  }
  child.once('error', (e) => trapLog(`spawn error: ${e?.message || e}`))
  child.unref()
  if (!child.pid) {
    trapLog('cloudflared spawn failed: no pid')
    return false
  }
  writePid(TUNNEL_PID, child.pid)
  trapLog(`cloudflared started pid=${child.pid} protocol=http2 edge=4`)
  await sleep(1500)
  if (!alive(child.pid)) {
    trapLog('cloudflared died right after start')
    unlink(TUNNEL_PID)
    return false
  }
  return true
}

async function stopTunnel() {
  const pid = readPid(TUNNEL_PID)
  if (pid && (await pidIsCloudflared(pid))) await terminatePid(pid)
  unlink(TUNNEL_PID)
  tunnelReadyCache = { ok: false, at: now(), connections: 0, known: false }
  tunnelDownStreak = 0
}

// ---------- heartbeat / pool ----------
async function heartbeat(startTunnelNow = true) {
  const pool = readPool()
  if (!pool?.deviceId || !pool?.deviceSecret) return false
  const ready = await tunnelReady()
  let res
  try {
    res = await fetch(`${pool.url}/api/device/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-device-id': pool.deviceId,
        'x-device-secret': pool.deviceSecret,
      },
      body: JSON.stringify({
        version: ver,
        platform: `${process.platform}/${process.arch}`,
        tunnel: ready.known ? ready.ok : false,
      }),
      signal: AbortSignal.timeout(25_000),
    })
  } catch (e) {
    heartbeatFails += 1
    if (heartbeatFails >= 2) {
      pool.lastError = human(e)
      writePool(pool)
    }
    return false
  }
  const data = await res.json().catch(() => ({}))
  if (res.status === 401) {
    await stopTunnel()
    unlink(POOL)
    return false
  }
  if (!res.ok) {
    heartbeatFails += 1
    pool.lastError = data.error || `HTTP ${res.status}`
    writePool(pool)
    return false
  }
  heartbeatFails = 0
  pool.lastHeartbeat = now()
  pool.lastError = ''
  writePool(pool)
  if (data.enabled === false) {
    saveState({ tunnelEnabled: false })
    await stopTunnel()
    return false
  }
  if (startTunnelNow) await startTunnel()
  return true
}

function poolStatus() {
  const pool = readPool()
  if (!pool?.deviceId) return { joined: false, status: '未接入', tone: 'muted', hostname: '', lastError: '' }
  const age = pool.lastHeartbeat ? now() - pool.lastHeartbeat : null
  if (pool.lastError) return { joined: true, status: '心跳失败', tone: 'warn', hostname: pool.hostname || '', lastError: pool.lastError }
  if (age === null) return { joined: true, status: '等待心跳', tone: 'warn', hostname: pool.hostname || '', lastError: '' }
  if (age > 180000) return { joined: true, status: '离线', tone: 'bad', hostname: pool.hostname || '', lastError: '' }
  if (!tunnelRunning()) return { joined: true, status: '隧道未运行', tone: 'bad', hostname: pool.hostname || '', lastError: lastTunnelError }
  if (!tunnelReadyCache.ok) return { joined: true, status: '隧道重连中', tone: 'warn', hostname: pool.hostname || '', lastError: lastTunnelError }
  return { joined: true, status: '在线', tone: 'good', hostname: pool.hostname || '', lastError: '' }
}

// ---------- reconcile ----------
let busyApi = false
let busyTunnel = false

async function reconcileApi(state) {
  if (busyApi) return
  busyApi = true
  try {
    const health = await apiHealth()
    if (state.apiEnabled) {
      if (!health) await startApi()
    } else if (health || (await portOpen(API_PORT)) || (await portOpen(WEB_PORT))) {
      await stopApi()
    }
  } catch (e) {
    lastError = human(e)
  } finally {
    busyApi = false
  }
}

async function reconcileTunnel(state) {
  if (busyTunnel) return
  busyTunnel = true
  try {
    const pool = readPool()
    if (!pool?.tunnelToken) return
    if (!state.tunnelEnabled) {
      if (await tunnelRunningVerified()) await stopTunnel()
      return
    }
    const verified = await tunnelRunningVerified()
    if (!verified) {
      if (tunnelRunning()) unlink(TUNNEL_PID)
      await startTunnel()
      return
    }
    const ready = await tunnelReady()
    tunnelReadyCache = { ...ready, at: now() }
    if (ready.known && !ready.ok) {
      tunnelDownStreak += 1
      if (tunnelDownStreak >= 2) {
        trapLog('tunnel unhealthy, restarting')
        tunnelDownStreak = 0
        await stopTunnel()
        await startTunnel()
      }
    } else {
      tunnelDownStreak = 0
    }
  } catch (e) {
    lastTunnelError = human(e)
  } finally {
    busyTunnel = false
  }
}

async function reconcileAll() {
  if (stopping) return
  const state = loadState()
  await reconcileApi(state)
  await reconcileTunnel(state)
}

// ---------- HTTP API ----------
async function statusPayload() {
  const state = loadState()
  const pool = readPool()
  const [body, tReady, tRunning] = await Promise.all([
    apiHealth(),
    tunnelReady(),
    tunnelRunningVerified(),
  ])
  const p = poolStatus()
  return {
    ok: true,
    version: ver,
    supervisor: { pid: process.pid, uptime: now() - startedAt, port: CONTROL_PORT },
    state,
    api: {
      enabled: state.apiEnabled,
      installed: fs.existsSync(BIN),
      running: Boolean(body),
      pid: readPid(PID) || null,
      baseUrl: `http://127.0.0.1:${API_PORT}/v1`,
      webUrl: `http://127.0.0.1:${WEB_PORT}`,
      models: body?.models?.total ?? body?.models ?? '—',
      error: lastError || '',
    },
    tunnel: {
      enabled: state.tunnelEnabled,
      joined: Boolean(pool?.tunnelToken),
      installed: fs.existsSync(CLOUDFLARED),
      running: tRunning,
      ready: tReady.ok,
      connections: tReady.connections,
      pid: readPid(TUNNEL_PID) || null,
      hostname: pool?.hostname || '',
      error: lastTunnelError || '',
    },
    pool: p,
    at: now(),
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => {
      body += c
      if (body.length > 256 * 1024) req.destroy()
    })
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}

async function applyControl(body) {
  const action = String(body.action || '')
  const target = String(body.target || 'all')
  if (action === 'mode') {
    const patch = {}
    if (target === 'api' || target === 'all') patch.apiEnabled = Boolean(body.enabled)
    if (target === 'tunnel' || target === 'all') patch.tunnelEnabled = Boolean(body.enabled)
    if (body.keepAlive !== undefined) patch.keepAlive = Boolean(body.keepAlive)
    saveState(patch)
    return '已更新模式'
  }
  if (action === 'keepAlive') {
    saveState({ keepAlive: Boolean(body.enabled) })
    return '已更新自动重启'
  }
  if (action === 'heartbeat') {
    await heartbeat(true)
    return poolStatus().status
  }
  if (action === 'start' || action === 'stop' || action === 'restart') {
    const patch = {}
    if (target === 'api' || target === 'all') patch.apiEnabled = action !== 'stop'
    if (target === 'tunnel' || target === 'all') patch.tunnelEnabled = action !== 'stop'
    saveState(patch)
    if (target === 'api' || target === 'all') {
      if (action === 'start') await startApi()
      if (action === 'stop') await stopApi()
      if (action === 'restart') { await stopApi(); await startApi() }
    }
    let message = action === 'stop' ? '已停止' : '已启动'
    if (target === 'tunnel' || target === 'all') {
      const haveBinary = existingBinaryOk(CLOUDFLARED)
      if (action === 'stop') {
        await stopTunnel()
      } else if (haveBinary) {
        if (action === 'restart') await stopTunnel()
        await startTunnel()
      } else {
        void ensureCloudflared().then((ok) => { if (ok) return startTunnel() }).catch(() => {})
        message = '正在后台安装 cloudflared'
      }
    }
    return message
  }
  if (action === 'reload') return '已重载'
  if (action === 'shutdown') {
    stopping = true
    setTimeout(() => process.exit(0), 50)
    return '守护进程退出'
  }
  return '未知操作'
}

function statusPage() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>本地服务状态</title><style>
body{font-family:-apple-system,system-ui,"PingFang SC",sans-serif;background:#0f1115;color:#e6e6e6;margin:0;padding:18px}
h1{font-size:18px;margin:0 0 14px}
.card{background:#171a21;border:1px solid #262b36;border-radius:12px;padding:14px;margin-bottom:12px}
.row{display:flex;justify-content:space-between;padding:5px 0;font-size:13px;border-bottom:1px solid #20242d}
.row:last-child{border:0}
.k{color:#8b94a7}.good{color:#3ddc84}.warn{color:#f5c451}.bad{color:#ff6b6b}
.b{display:inline-block;padding:7px 14px;border-radius:8px;border:1px solid #333c4d;background:#1e2430;color:#e6e6e6;font-size:13px;margin:4px 6px 0 0;cursor:pointer}
.b.primary{background:#2b6cff;border-color:#2b6cff}
.b.danger{background:#5a1f26;border-color:#7a2a33}
</style></head><body>
<h1>本地服务状态 <span id="v" class="k" style="font-size:12px"></span></h1>
<div id="app">加载中…</div>
<script>
function el(id){return document.getElementById(id)}
function cls(v){return v==='good'?'good':v==='warn'?'warn':v==='bad'?'bad':'k'}
async function load(){
  try{
    const d=await (await fetch('/status')).json();
    el('v').textContent='v'+d.version+' · pid '+d.supervisor.pid;
    const api=d.api,t=d.tunnel,p=d.pool;
    el('app').innerHTML='<div class="card"><div class="row"><span class="k">opencode2api</span><span class="'+(api.running?'good':'bad')+'">'+(api.running?'运行中':'已停止')+'</span></div>'+
      '<div class="row"><span class="k">PID / 模型</span><span>'+(api.pid||'—')+' / '+api.models+'</span></div>'+
      '<div class="row"><span class="k">API</span><span>'+api.baseUrl+'</span></div>'+
      '<div class="row"><span class="k">后台</span><span>'+api.webUrl+'</span></div></div>'+
      '<div class="card"><div class="row"><span class="k">cloudflared 隧道</span><span class="'+(t.running&&t.ready?'good':t.running?'warn':'bad')+'">'+(t.ready?'在线':t.running?'重连中':'未运行')+'</span></div>'+
      '<div class="row"><span class="k">连接数 / PID</span><span>'+t.connections+' / '+(t.pid||'—')+'</span></div>'+
      '<div class="row"><span class="k">域名</span><span>'+(t.hostname||'—')+'</span></div>'+
      '<div class="row"><span class="k">设备池</span><span class="'+cls(p.tone)+'">'+p.status+'</span></div></div>'+
      '<div class="card"><button class="b primary" onclick="ctl(\\'start\\',\\'all\\')">启动全部</button>'+
      '<button class="b danger" onclick="ctl(\\'stop\\',\\'all\\')">停止全部</button>'+
      '<button class="b" onclick="ctl(\\'restart\\',\\'all\\')">重启全部</button>'+
      '<button class="b" onclick="ctl(\\'start\\',\\'api\\')">启动API</button>'+
      '<button class="b" onclick="ctl(\\'stop\\',\\'api\\')">停止API</button>'+
      '<button class="b" onclick="ctl(\\'start\\',\\'tunnel\\')">启动隧道</button>'+
      '<button class="b" onclick="ctl(\\'stop\\',\\'tunnel\\')">停止隧道</button>'+
      '<button class="b" onclick="ctl(\\'heartbeat\\',\\'all\\')">立即心跳</button></div>';
  }catch(e){el('app').textContent='读取失败：'+e}
}
async function ctl(action,target){
  const r=await fetch('/control',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:action,target:target})});
  alert((await r.json()).message||'完成');load();
}
load();setInterval(load,3000);
</script></body></html>`
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const send = (code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' })
    res.end(body)
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return send(200, statusPage(), 'text/html; charset=utf-8')
  }
  if (req.method === 'GET' && url.pathname === '/healthz') {
    return send(200, JSON.stringify({ ok: true, pid: process.pid }))
  }
  if (req.method === 'GET' && url.pathname === '/status') {
    return send(200, JSON.stringify(await statusPayload()))
  }
  if (req.method === 'POST' && url.pathname === '/control') {
    const body = await readBody(req)
    try {
      const message = await applyControl(body)
      const status = await statusPayload()
      return send(200, JSON.stringify({ ok: true, message, status }))
    } catch (e) {
      return send(500, JSON.stringify({ ok: false, message: human(e) }))
    }
  }
  return send(404, JSON.stringify({ ok: false, message: 'not found' }))
})

function controlHealth(timeout = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: CONTROL_PORT, path: '/healthz', timeout }, (res) => {
      res.resume()
      resolve(true)
    })
    req.on('error', () => resolve(false))
    req.on('timeout', () => { req.destroy(); resolve(false) })
  })
}

async function main() {
  fs.mkdirSync(DATA, { recursive: true })
  if (await controlHealth()) process.exit(0)
  writePid(SUP_PID, process.pid)
  const cleanup = () => unlink(SUP_PID)
  process.on('exit', cleanup)
  process.on('SIGTERM', () => { stopping = true; cleanup(); process.exit(0) })
  process.on('SIGINT', () => { stopping = true; cleanup(); process.exit(0) })
  process.on('SIGHUP', () => {})

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') process.exit(0)
    console.error(e)
  })
  server.listen(CONTROL_PORT, '127.0.0.1', () => {
    logLine(LOG, `supervisor v${ver} pid=${process.pid} control=127.0.0.1:${CONTROL_PORT}`)
  })

  trapLog(`startup bin=${CLOUDFLARED} platform=${process.platform} exists=${fs.existsSync(CLOUDFLARED)} ok=${existingBinaryOk(CLOUDFLARED)} size=${(() => { try { return fs.statSync(CLOUDFLARED).size } catch { return -1 } })()}`)
  await reconcileAll()
  setInterval(() => { void reconcileAll() }, 5000)
  setInterval(() => {
    const state = loadState()
    if (state.tunnelEnabled && readPool()?.tunnelToken) void heartbeat(true)
  }, 60_000)
}

void main()
