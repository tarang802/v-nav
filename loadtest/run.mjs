// V-Nav load test harness. See docs/LOAD_TESTING.md.
//
//   node loadtest/run.mjs sockets --apis http://localhost:3100 --sockets 500 --sharers 200 --seconds 180
//   node loadtest/run.mjs sockets --apis http://localhost:3100,http://localhost:3101 --drop   (scenarios D + E)
//   node loadtest/run.mjs api --apis http://localhost:3100 --rate 100 --seconds 60          (scenario C)
//
// Needs loadtest/.data/seed.json from `npm --prefix server run loadtest:seed` (tokens last 15 minutes).
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const require = createRequire(resolve(root, 'server/package.json'))
const { io } = require('socket.io-client')

const [mode = 'sockets', ...rest] = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = rest.indexOf(`--${name}`)
  if (i < 0) return fallback
  const v = rest[i + 1]
  return v === undefined || v.startsWith('--') ? true : v
}
const APIS = String(flag('apis', 'http://localhost:3100')).split(',')
const SOCKETS = Number(flag('sockets', 500))
const SHARERS = Number(flag('sharers', 200))
const SECONDS = Number(flag('seconds', 180))
const RAMP_SECONDS = Number(flag('ramp', 60))
const RATE = Number(flag('rate', 100))
const DROP = Boolean(flag('drop', false))
const LABEL = String(flag('label', mode))

const seed = JSON.parse(readFileSync(resolve(here, '.data/seed.json'), 'utf8'))
const ageMin = (Date.now() - Date.parse(seed.createdAt)) / 60_000
if (ageMin > 13) throw new Error(`seed.json is ${ageMin.toFixed(1)} min old; access tokens last 15 min. Run the seed again.`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const pct = (arr, p) => {
  if (arr.length === 0) return null
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}
const summary = (arr) => ({ n: arr.length, p50: pct(arr, 50), p95: pct(arr, 95), p99: pct(arr, 99), max: arr.length ? Math.max(...arr) : null })

// ── Campus geometry: random walks stay inside the real boundary ──
const boundary = JSON.parse(readFileSync(resolve(root, 'server/data/campus-boundary.geojson'), 'utf8')).features[0].geometry.coordinates[0]
const inside = (lng, lat) => {
  let ok = false
  for (let i = 0, j = boundary.length - 1; i < boundary.length; j = i++) {
    const [xi, yi] = boundary[i]
    const [xj, yj] = boundary[j]
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) ok = !ok
  }
  return ok
}
const xs = boundary.map((p) => p[0])
const ys = boundary.map((p) => p[1])
const randomPoint = () => {
  for (;;) {
    const lng = Math.min(...xs) + Math.random() * (Math.max(...xs) - Math.min(...xs))
    const lat = Math.min(...ys) + Math.random() * (Math.max(...ys) - Math.min(...ys))
    if (inside(lng, lat)) return { lng, lat }
  }
}
const step = (p) => {
  for (let k = 0; k < 10; k++) {
    const next = { lng: p.lng + (Math.random() - 0.5) * 0.0003, lat: p.lat + (Math.random() - 0.5) * 0.0003 }
    if (inside(next.lng, next.lat)) return next
  }
  return p
}

// ── Server-side observations ──
async function scrape(api) {
  try {
    const text = await (await fetch(`${api}/metrics`)).text()
    const val = (name) => {
      const m = new RegExp(`^${name}(?:\\{[^}]*\\})? ([0-9.e+-]+)$`, 'm').exec(text)
      return m ? Number(m[1]) : null
    }
    return {
      rssMB: Math.round((val('process_resident_memory_bytes') ?? 0) / 1e6),
      heapMB: Math.round((val('nodejs_heap_size_used_bytes') ?? 0) / 1e6),
      loopLagP99ms: Math.round((val('nodejs_eventloop_lag_p99_seconds') ?? 0) * 1000),
      sockets: val('socketio_connected_clients'),
    }
  } catch {
    return null
  }
}
function mongoOps() {
  const out = execFileSync('docker', ['compose', 'exec', '-T', 'mongo', 'mongosh', '--quiet', '--eval', 'const o = db.serverStatus().opcounters; JSON.stringify(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Number(v)])))'], { cwd: root }).toString()
  return JSON.parse(out.trim().split('\n').pop())
}
function redisKeys(pattern) {
  const out = execFileSync('docker', ['compose', 'exec', '-T', 'redis', 'sh', '-c', `redis-cli -n 2 --scan --pattern '${pattern}' | wc -l`], { cwd: root }).toString()
  return Number(out.trim())
}

// ── Scenarios A, B, D, E: sockets and location ──
async function runSockets() {
  const users = seed.users.slice(0, SOCKETS)
  const sharerIds = new Set(users.slice(0, SHARERS).map((u) => u.userId))
  const friendsOf = new Map(seed.users.map((u) => [u.userId, new Set(u.friends)]))

  const stats = {
    connectMs: [],
    connectFailures: 0,
    unexpectedDisconnects: 0,
    deliveries: 0,
    latencyMs: [],
    nonFriendDeliveries: 0,
    rejected: {},
    sent: 0,
    reconnectMs: [],
    reconnectFailures: 0,
    perInstance: {},
  }
  const clients = []
  let stopping = false

  const connectOne = (u, index) =>
    new Promise((resolveConnect) => {
      const api = APIS[index % APIS.length]
      const started = Date.now()
      const socket = io(api, { transports: ['websocket'], auth: { token: u.token }, reconnection: false, forceNew: true, timeout: 20_000 })
      const c = { user: u, socket, api, dropping: false }
      socket.once('connect', () => {
        stats.connectMs.push(Date.now() - started)
        stats.perInstance[api] = (stats.perInstance[api] ?? 0) + 1
        resolveConnect(c)
      })
      socket.once('connect_error', () => {
        stats.connectFailures++
        resolveConnect(null)
      })
      socket.on('disconnect', () => {
        if (!stopping && !c.dropping) stats.unexpectedDisconnects++
      })
      socket.on('friend:location', (l) => {
        stats.deliveries++
        stats.latencyMs.push(Date.now() - l.ts)
        if (!friendsOf.get(u.userId)?.has(l.userId)) stats.nonFriendDeliveries++
      })
      socket.on('location:rejected', (r) => {
        stats.rejected[r.code] = (stats.rejected[r.code] ?? 0) + 1
      })
    })

  console.log(`[${LABEL}] connecting ${users.length} sockets over ${RAMP_SECONDS}s to ${APIS.join(', ')}`)
  const opsBefore = mongoOps()
  const gap = (RAMP_SECONDS * 1000) / users.length
  const pending = []
  for (let i = 0; i < users.length; i++) {
    pending.push(connectOne(users[i], i).then((c) => c && clients.push(c)))
    await sleep(gap)
  }
  await Promise.all(pending)
  console.log(`[${LABEL}] connected ${clients.length}, failures ${stats.connectFailures}`)

  // Sharers start sharing, then walk around campus.
  const sharers = clients.filter((c) => sharerIds.has(c.user.userId))
  await Promise.all(sharers.map((c) => c.socket.timeout(10_000).emitWithAck('location:share:start', { durationMinutes: 60 }).catch(() => null)))
  for (const c of sharers) {
    c.pos = randomPoint()
    const tick = () => {
      if (stopping || !c.socket.connected) return
      c.pos = step(c.pos)
      c.socket.emit('location:update', { lat: c.pos.lat, lng: c.pos.lng, accuracy: 10, ts: Date.now() })
      stats.sent++
      c.timer = setTimeout(tick, 3000 + Math.random() * 7000)
    }
    c.timer = setTimeout(tick, Math.random() * 3000)
  }

  // Scenario E: every 30 s drop 30 % of the sockets and reconnect them.
  let dropTimer
  if (DROP) {
    dropTimer = setInterval(async () => {
      const victims = clients.filter(() => Math.random() < 0.3)
      await Promise.all(
        victims.map(async (c) => {
          c.dropping = true
          c.socket.disconnect()
          const started = Date.now()
          c.socket.auth = { token: c.user.token }
          c.socket.connect()
          const ok = await new Promise((r) => {
            const t = setTimeout(() => r(false), 35_000)
            c.socket.once('connect', () => {
              clearTimeout(t)
              r(true)
            })
          })
          if (ok) stats.reconnectMs.push(Date.now() - started)
          else stats.reconnectFailures++
          c.dropping = false
        }),
      )
    }, 30_000)
  }

  const samples = []
  const sampler = setInterval(async () => {
    for (const api of APIS) samples.push({ api, ...(await scrape(api)) })
  }, 5000)

  await sleep(SECONDS * 1000)
  stopping = true
  clearInterval(sampler)
  clearInterval(dropTimer)
  for (const c of sharers) clearTimeout(c.timer)
  const opsAfter = mongoOps()
  for (const c of clients) c.socket.disconnect()

  const mongoDelta = Object.fromEntries(Object.keys(opsAfter).map((k) => [k, opsAfter[k] - opsBefore[k]]))
  const maxBy = (key) => Math.max(...samples.filter((s) => s[key] != null).map((s) => s[key]))
  console.log(`[${LABEL}] waiting 95 s to check presence expires…`)
  await sleep(95_000)
  const ghostPresence = redisKeys('presence:*')

  return {
    scenario: LABEL,
    instances: APIS.length,
    sockets: users.length,
    sharers: SHARERS,
    holdSeconds: SECONDS,
    connect: { ok: clients.length, failures: stats.connectFailures, ms: summary(stats.connectMs), perInstance: stats.perInstance },
    unexpectedDisconnects: stats.unexpectedDisconnects,
    location: {
      sent: stats.sent,
      deliveries: stats.deliveries,
      latencyMs: summary(stats.latencyMs),
      nonFriendDeliveries: stats.nonFriendDeliveries,
      rejected: stats.rejected,
    },
    reconnect: DROP ? { ok: stats.reconnectMs.length, failures: stats.reconnectFailures, ms: summary(stats.reconnectMs) } : null,
    server: { maxRssMB: maxBy('rssMB'), maxHeapMB: maxBy('heapMB'), maxLoopLagP99ms: maxBy('loopLagP99ms') },
    mongoOpsDuringRun: mongoDelta,
    presenceKeys95sAfterDisconnect: ghostPresence,
  }
}

// ── Scenario C: API burst ──
async function runApi() {
  const users = seed.users
  const bbox = '80.150,12.838,80.163,12.848'
  const pick = () => users[Math.floor(Math.random() * users.length)]
  const ops = [
    ['GET /users/me', () => ['GET', '/api/v1/users/me']],
    ['GET /friends', () => ['GET', '/api/v1/friends?limit=20']],
    ['GET /friends/requests/incoming', () => ['GET', '/api/v1/friends/requests/incoming']],
    ['GET /events', () => ['GET', '/api/v1/events?limit=20']],
    ['GET /events/map', () => ['GET', `/api/v1/events/map?bbox=${bbox}`]],
    ['GET /users/lookup', () => ['GET', '/api/v1/users/lookup?code=VNAV-ZZZZZ']],
    [
      'POST /events',
      () => {
        const p = randomPoint()
        const start = Date.now() + 3_600_000 + Math.random() * 7 * 86_400_000
        return ['POST', '/api/v1/events', {
          title: 'Load test event',
          category: 'other',
          location: p,
          venue: { label: 'Load test' },
          startsAt: new Date(start).toISOString(),
          endsAt: new Date(start + 7_200_000).toISOString(),
          visibility: Math.random() < 0.7 ? 'campus' : 'friends',
        }]
      },
    ],
  ]
  // Mostly reads; one write in ten.
  const weights = [2, 2, 1, 2, 2, 0.5, 1]
  const total = weights.reduce((a, b) => a + b, 0)
  const choose = () => {
    let r = Math.random() * total
    for (let i = 0; i < ops.length; i++) if ((r -= weights[i]) < 0) return ops[i]
    return ops[0]
  }

  const byOp = {}
  let errors = 0
  let statuses = {}
  const inflight = new Set()
  const started = Date.now()
  console.log(`[${LABEL}] ${RATE} requests/s for ${SECONDS}s against ${APIS.join(', ')}`)
  let n = 0
  // Open-loop pacing: send every request that is due by now, then yield. A plain sleep(1000 / RATE)
  // cannot reach 100/s on Windows, whose timers fire about every 15 ms.
  const fire = () => {
    const [name, make] = choose()
    const [method, path, body] = make()
    const api = APIS[n++ % APIS.length]
    const user = pick()
    const t0 = performance.now()
    const p = fetch(api + path, {
      method,
      headers: { Authorization: `Bearer ${user.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
      .then(async (res) => {
        await res.arrayBuffer()
        const ms = performance.now() - t0
        ;(byOp[name] ??= []).push(ms)
        statuses[res.status] = (statuses[res.status] ?? 0) + 1
        // 404 for the unknown lookup code is the expected answer.
        if (res.status >= 400 && !(name === 'GET /users/lookup' && res.status === 404)) errors++
      })
      .catch(() => {
        errors++
      })
      .finally(() => inflight.delete(p))
    inflight.add(p)
  }
  while (Date.now() - started < SECONDS * 1000) {
    const due = Math.floor(((Date.now() - started) / 1000) * RATE)
    while (n < due) fire()
    await sleep(5)
  }
  await Promise.all(inflight)
  const all = Object.values(byOp).flat()
  const reads = Object.entries(byOp).filter(([k]) => k.startsWith('GET')).flatMap(([, v]) => v)
  const writes = Object.entries(byOp).filter(([k]) => !k.startsWith('GET')).flatMap(([, v]) => v)
  const round = (s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 10) / 10 : v]))
  const server = await scrape(APIS[0])
  return {
    scenario: LABEL,
    instances: APIS.length,
    targetRate: RATE,
    seconds: SECONDS,
    requests: all.length,
    achievedRate: Math.round((all.length / SECONDS) * 10) / 10,
    errorRate: all.length ? errors / all.length : null,
    statuses,
    readsMs: round(summary(reads)),
    writesMs: round(summary(writes)),
    perOperation: Object.fromEntries(Object.entries(byOp).map(([k, v]) => [k, round(summary(v))])),
    serverAfter: server,
  }
}

const result = mode === 'api' ? await runApi() : await runSockets()
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
mkdirSync(resolve(here, 'report'), { recursive: true })
const file = resolve(here, 'report', `${stamp}-${LABEL}.json`)
writeFileSync(file, JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 2))
console.log(`saved ${file}`)
process.exit(0)
