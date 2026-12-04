import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { parse } from '@babel/parser'
import { transformSync } from 'rolldown/experimental'
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm'
import * as transport from '../src/platform/connectionTransport.ts'

/**
 * 模拟华为鸿蒙低版本 WebView（如鸿蒙 4 华为 WebView / 鸿蒙 NEXT 5.0 ArkWeb Chromium 114，
 * 以及更老的 Chromium 99 WebView）缺失 AbortSignal.any / AbortSignal.timeout / throwIfAborted 的运行环境。
 */
function createLegacyAbortEnv({ hasTimeout, hasThrowIfAborted }) {
  class LegacyAbortSignal extends EventTarget {
    aborted = false
    reason = undefined
    onabort = null
  }
  if (hasThrowIfAborted) {
    LegacyAbortSignal.prototype.throwIfAborted = function throwIfAborted() {
      if (this.aborted) throw this.reason
    }
  }
  if (hasTimeout) {
    LegacyAbortSignal.timeout = function timeout(ms) {
      const controller = new LegacyAbortController()
      const timer = setTimeout(() => {
        controller.abort(new DOMException('signal timed out', 'TimeoutError'))
      }, ms)
      if (typeof timer.unref === 'function') timer.unref()
      return controller.signal
    }
  }
  class LegacyAbortController {
    constructor() {
      this.signal = new LegacyAbortSignal()
    }
    abort(reason = new DOMException('This operation was aborted', 'AbortError')) {
      if (this.signal.aborted) return
      this.signal.aborted = true
      this.signal.reason = reason
      const event = new Event('abort')
      if (typeof this.signal.onabort === 'function') this.signal.onabort(event)
      this.signal.dispatchEvent(event)
    }
  }
  return { AbortController: LegacyAbortController, AbortSignal: LegacyAbortSignal }
}

async function loadTsModule(relativePath, imports, context) {
  const source = stripTypeScriptTypes(await fs.readFile(new URL(relativePath, import.meta.url), 'utf8'))
  const module = new SourceTextModule(source, { context })
  await module.link(name => {
    const dep = imports[name]
    assert.ok(dep, `unexpected import: ${name} in ${relativePath}`)
    return new SyntheticModule(Object.keys(dep), function () {
      for (const [key, value] of Object.entries(dep)) this.setExport(key, value)
    }, { context })
  })
  await module.evaluate()
  return module.namespace
}

async function loadServerConnectionInContext(context, { fetchImpl, nativeProbeImpl, platform = 'android' }) {
  context.fetch = fetchImpl
  context.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
  const serverUrl = await loadTsModule('../src/mobile/serverUrl.ts', {
    '../platform/connectionTransport': transport,
  }, context)

  let abortSignalModule = null
  try {
    abortSignalModule = await loadTsModule('../src/platform/abortSignal.ts', {}, context)
  } catch {
    // 兼容模块尚未创建时忽略，供红灯阶段使用
  }

  const imports = {
    '@capacitor/core': {
      registerPlugin: () => ({
        configure: async ({ url }) => ({ url: url ? `http://127.0.0.1:43210/token` : '' }),
        probe: async ({ url }) => nativeProbeImpl(url),
      }),
    },
    './runtime': {
      getRuntimePlatform: () => platform,
      getHarmonyBridge: () => ({
        configureServerConnection: async ({ url }) => ({ url: url ? `http://127.0.0.1:43210/token` : '' }),
        probeServerConnection: async ({ url }) => nativeProbeImpl(url),
      }),
    },
    './connectionTransport': transport,
    '../mobile/serverUrl': serverUrl,
  }
  if (abortSignalModule) imports['./abortSignal'] = abortSignalModule

  return loadTsModule('../src/platform/serverConnection.ts', imports, context)
}

async function loadAppInContext(context, { selectServerImpl, fetchImpl }) {
  const storage = new Map()
  const states = []
  let cursor = 0
  let user = null
  let tokens = ''
  const effects = []
  const node = (type, props) => ({ type, props: props || {} })

  let abortSignalModule = null
  try {
    abortSignalModule = await loadTsModule('../src/platform/abortSignal.ts', {}, context)
  } catch {
    // 兼容模块尚未创建时忽略
  }

  const auth = Object.assign(() => user, {
    getState: () => ({
      login: value => { user = value },
      logout: () => { user = null },
      markAuthResolved() {},
    }),
  })

  function holder(initial) {
    const index = cursor++
    if (!(index in states)) states[index] = initial()
    return states[index]
  }

  const mocks = {
    useEffect: fn => { effects.push(fn) },
    useMemo: fn => holder(fn),
    useRef: value => holder(() => ({ current: value })),
    useState: initial => {
      const index = cursor
      const value = holder(() => typeof initial === 'function' ? initial() : initial)
      return [value, next => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
    },
    lazy: () => 'Lazy',
    Suspense: 'Suspense',
    jsx: node,
    jsxs: node,
    Fragment: 'Fragment',
    useLocation: () => ({ pathname: '/' }),
    useNavigate: () => () => {},
    useAuthStore: auth,
    useSocket: () => ({ socket: null, connected: false }),
    useSystemSettingsStore: { getState: () => ({ invalidate() {}, fetchSettings() {} }) },
    readServerPolicy: () => false,
    saveServerPolicy() {},
    normalizeServerUrl: value => value,
    selectServer: selectServerImpl,
    applyServerPolicy: async () => {},
    connectionUrl: value => value,
    listSavedServers: () => [],
    rememberServer: () => Promise.resolve([]),
    readSavedPassword: () => Promise.resolve(''),
    removeSavedServer: async () => [],
    getAccessToken: () => tokens,
    getRefreshToken: () => 'refresh-token',
    saveAuthTokens: value => { tokens = value },
    clearAuthTokens: () => { tokens = '' },
    isGlobalAppearanceRuntime: () => false,
    useScreenShareCapabilities: () => ({}),
    apiFetch: async url => Response.json(url.endsWith('/api/rooms') ? { success: true, rooms: [] } : { success: true, user }),
    ...(abortSignalModule || {}),
  }

  context.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  }
  context.fetch = fetchImpl

  const source = await fs.readFile(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const imports = new Map([['react/jsx-runtime', ['jsx', 'jsxs', 'Fragment']]])
  const ast = parse(source, { sourceType: 'module', plugins: ['typescript', 'jsx'] })
  for (const statement of ast.program.body) {
    if (statement.type !== 'ImportDeclaration') continue
    const names = statement.specifiers.map(item => item.type === 'ImportDefaultSpecifier' ? 'default' : item.imported.name)
    imports.set(statement.source.value, names)
  }
  const output = transformSync('App.tsx', source, { lang: 'tsx', target: 'es2022', jsx: { runtime: 'automatic' } })
  const module = new SourceTextModule(output.code, { context })
  await module.link(specifier => new SyntheticModule(imports.get(specifier), function () {
    for (const name of imports.get(specifier)) this.setExport(name, mocks[name] ?? (() => {}))
  }, { context }))
  await module.evaluate()

  const render = () => { cursor = 0; effects.length = 0; return module.namespace.default() }
  function find(predicate, tree = render()) {
    if (!tree || typeof tree !== 'object') return
    if (predicate(tree)) return tree
    for (const child of [tree.props?.children].flat(Infinity)) {
      if (child == null) continue
      const found = find(predicate, child)
      if (found) return found
    }
  }

  return {
    change: (id, value) => find(n => n.props.id === id).props.onChange({ target: { value } }),
    switchGuest: () => find(n => n.type === 'button' && Array.isArray(n.props.children) && n.props.children.includes('游客进入')).props.onClick(),
    submit: () => find(n => n.type === 'form').props.onSubmit({ preventDefault() {} }),
    message: () => find(n => n.props.className === 'error-banner')?.props.children,
    get user() { return user },
    get tokens() { return tokens },
  }
}

for (const profile of [
  { name: 'HarmonyOS WebView / ArkWeb Chromium 114 (no AbortSignal.any)', hasTimeout: true, hasThrowIfAborted: true },
  { name: 'Legacy HarmonyOS WebView Chromium 99 (no AbortSignal.any/timeout/throwIfAborted)', hasTimeout: false, hasThrowIfAborted: false },
]) {
  test(`detect server and guest login succeed in ${profile.name}`, async () => {
    const legacy = createLegacyAbortEnv(profile)
    const context = createContext({
      ...legacy,
      DOMException,
      Event,
      EventTarget,
      Headers,
      Response,
      URL,
      TypeError,
      Error,
      setTimeout,
      clearTimeout,
      console,
    })

    let probeFetchCount = 0
    let nativeProbeCount = 0
    let guestFetchCount = 0

    const serverConnection = await loadServerConnectionInContext(context, {
      fetchImpl: async () => {
        probeFetchCount++
        return Response.json({
          success: true,
          settings: { roomCreationMode: 'admin-only', registrationMode: 'approval' },
        })
      },
      nativeProbeImpl: async () => {
        nativeProbeCount++
        return { ok: true, code: 'response', status: 200 }
      },
    })

    const app = await loadAppInContext(context, {
      selectServerImpl: serverConnection.selectServer,
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/auth/public-settings')) {
          probeFetchCount++
          return Response.json({
            success: true,
            settings: { roomCreationMode: 'admin-only', registrationMode: 'approval' },
          })
        }
        guestFetchCount++
        return Response.json({
          success: true,
          accessToken: 'guest-access-token',
          refreshToken: 'guest-refresh-token',
          user: { id: 0, username: 'guest', role: 'guest' },
        })
      },
    })

    app.change('server-url', 'https://zv.example.test')
    app.switchGuest()

    // 第一步：检测服务器地址（必须通过 WebView fetch，不能因 JS TypeError 落入 probeNative 假通过）
    await app.submit()
    assert.equal(app.message(), undefined, `detection failed unexpectedly: ${app.message()}`)
    assert.equal(probeFetchCount, 1, 'server probe must succeed via WebView fetch')
    assert.equal(nativeProbeCount, 0, 'native probe must not mask a WebView fetch runtime error')

    // 第二步：游客登录
    await app.submit()
    assert.equal(app.message(), undefined, `guest login failed unexpectedly: ${app.message()}`)
    assert.equal(guestFetchCount, 1, 'guest login fetch must be sent')
    assert.equal(app.user?.role, 'guest')
    assert.equal(app.tokens, 'guest-access-token')
    transport.clearConnectionTransport()
  })
}

test('server probe does not report ok when WebView fetch fails even if native probe succeeds', async () => {
  const legacy = createLegacyAbortEnv({ hasTimeout: true, hasThrowIfAborted: true })
  const context = createContext({
    ...legacy,
    DOMException,
    Event,
    EventTarget,
    Headers,
    Response,
    URL,
    TypeError,
    Error,
    setTimeout,
    clearTimeout,
    console,
  })

  const serverConnection = await loadServerConnectionInContext(context, {
    fetchImpl: async () => { throw new TypeError('Failed to fetch') },
    nativeProbeImpl: async () => ({ ok: true, code: 'response', status: 200 }),
  })

  const controller = new legacy.AbortController()
  await assert.rejects(
    serverConnection.selectServer('https://zv.example.test', 'auto', false, controller.signal),
    /无法连接|通道/,
  )
  transport.clearConnectionTransport()
})

test('non-network JS TypeError is not misreported as network or CORS failure in App', async () => {
  const legacy = createLegacyAbortEnv({ hasTimeout: true, hasThrowIfAborted: true })
  const context = createContext({
    ...legacy,
    DOMException,
    Event,
    EventTarget,
    Headers,
    Response,
    URL,
    TypeError,
    Error,
    setTimeout,
    clearTimeout,
    console,
  })

  const app = await loadAppInContext(context, {
    selectServerImpl: async () => { throw new TypeError('someApi is not a function') },
    fetchImpl: async () => Response.json({ success: true }),
  })

  app.change('server-url', 'https://zv.example.test')
  await app.submit()
  assert.equal(app.message(), 'someApi is not a function')
})

test('HarmonyOS ServerConnection 502 error response includes CORS headers for ArkWeb', async () => {
  const servers = []
  const remote = {
    on() {},
    async bind() {},
    async connect() { throw new Error('TLS handshake failed') },
    async send() {},
    async close() {},
  }
  const socket = {
    Protocol: { TLSv12: 4, TLSv13: 5 },
    constructTCPSocketInstance: () => remote,
    constructTLSSocketInstance: () => remote,
    constructTCPSocketServerInstance() {
      const listeners = new Map()
      const server = {
        async listen() {},
        async getLocalAddress() { return { address: '127.0.0.1', port: 9876 } },
        async close() {},
        on(name, callback) { listeners.set(name, callback) },
        connect(local) { listeners.get('connect')(local) },
      }
      servers.push(server)
      return server
    },
  }
  const context = createContext({
    URL,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    Date,
    console,
    setTimeout: () => 0,
  })
  const module = await loadTsModule('../ZV-HarmonyOS/entry/src/main/ets/services/ServerConnection.ets', {
    '@kit.NetworkKit': { socket, http: {} },
    '@kit.ArkTS': {
      url: { URL },
      util: { TextEncoder, TextDecoder: class { decodeWithStream(data) { return new TextDecoder().decode(data) } } },
    },
    '@kit.CryptoArchitectureKit': {
      cryptoFramework: { createRandom: () => ({ generateRandomSync: () => ({ data: new Uint8Array(24).fill(11) }) }) },
    },
    '@kit.BasicServicesKit': { BusinessError: Error },
  }, context)

  const connection = new module.ServerConnection()
  const result = await connection.configure({ url: 'https://zv.example.test', allowUntrustedCertificate: false })
  const localUrl = new URL(result.url)
  const listeners = new Map()
  const replies = []
  servers[0].connect({
    on(name, callback) { listeners.set(name, callback) },
    async send({ data }) { replies.push(typeof data === 'string' ? data : new TextDecoder().decode(data)) },
    async close() {},
  })

  listeners.get('message')({
    message: new TextEncoder().encode(
      `POST ${localUrl.pathname}/api/auth/guest HTTP/1.1\r\n` +
      `Host: ${localUrl.host}\r\n` +
      `Origin: https://zviewer.local\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: 2\r\n\r\n{}`,
    ).buffer,
  })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  const responseText = replies.join('')
  assert.match(responseText, /^HTTP\/1\.1 502 Bad Gateway\r\n/)
  assert.match(responseText, /Access-Control-Allow-Origin: https:\/\/zviewer\.local\r\n/)
  assert.match(responseText, /Access-Control-Allow-Credentials: true\r\n/)
})

test('abortSignal polyfill restores throwIfAborted, timeout and any on Chromium 99 WebView', async () => {
  const legacy = createLegacyAbortEnv({ hasTimeout: false, hasThrowIfAborted: false })
  assert.equal(legacy.AbortSignal.any, undefined)
  assert.equal(legacy.AbortSignal.timeout, undefined)
  assert.equal(legacy.AbortSignal.prototype.throwIfAborted, undefined)

  const context = createContext({
    ...legacy,
    DOMException,
    Event,
    EventTarget,
    Error,
    Object,
    Array,
    setTimeout,
    clearTimeout,
    console,
  })
  await loadTsModule('../src/platform/abortSignal.ts', {}, context)

  assert.equal(typeof context.AbortSignal.any, 'function')
  assert.equal(typeof context.AbortSignal.timeout, 'function')
  assert.equal(typeof context.AbortSignal.prototype.throwIfAborted, 'function')

  // 1) Already-aborted input propagates its exact reason immediately
  const preAborted = new context.AbortController()
  preAborted.abort(new Error('already-stopped'))
  const other = new context.AbortController()
  const immediate = context.AbortSignal.any([other.signal, preAborted.signal])
  assert.equal(immediate.aborted, true)
  assert.throws(() => immediate.throwIfAborted(), /already-stopped/)

  // 2) First signal to abort triggers combined signal and removes listeners from remaining signals
  const first = new context.AbortController()
  const second = new context.AbortController()
  let removed = 0
  const origRemove = second.signal.removeEventListener.bind(second.signal)
  second.signal.removeEventListener = (...args) => { removed++; return origRemove(...args) }
  const combined = context.AbortSignal.any([first.signal, second.signal])
  assert.equal(combined.aborted, false)
  first.abort(new Error('user-cancelled'))
  assert.equal(combined.aborted, true)
  assert.throws(() => combined.throwIfAborted(), /user-cancelled/)
  assert.ok(removed >= 1, 'remaining input signals must detach listeners after abort')

  // 3) Timeout signal fires TimeoutError
  const timed = context.AbortSignal.timeout(15)
  assert.equal(timed.aborted, false)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(timed.aborted, true)
  assert.equal(timed.reason?.name, 'TimeoutError')
})

test('main.tsx installs abortSignal polyfill first and platform/App avoid bare AbortSignal.any/timeout', async () => {
  const mainSource = await fs.readFile(new URL('../src/main.tsx', import.meta.url), 'utf8')
  const firstImport = mainSource.split(/\r?\n/).find(line => line.trim().startsWith('import '))
  assert.equal(firstImport?.trim(), "import './platform/abortSignal'")

  for (const rel of ['../src/App.tsx', '../src/platform/serverConnection.ts', '../src/platform/bilibiliProxy.ts', '../src/platform/bilibiliResolvePreference.ts']) {
    const content = await fs.readFile(new URL(rel, import.meta.url), 'utf8')
    assert.equal(/AbortSignal\.(any|timeout)\s*\(/.test(content), false, `${rel} must use ./platform/abortSignal helpers`)
  }
})

