type AbortSignalConstructorLike = typeof AbortSignal & {
  any?: (signals: Iterable<AbortSignal>) => AbortSignal
  timeout?: (milliseconds: number) => AbortSignal
}

function createDomError(message: string, name: 'AbortError' | 'TimeoutError'): Error {
  if (typeof DOMException === 'function') {
    try {
      return new DOMException(message, name)
    } catch {
      // Fall back to a plain Error on legacy engines where DOMException is not constructible.
    }
  }
  const error = new Error(message)
  error.name = name
  return error
}

function abortReason(signal: AbortSignal): unknown {
  return 'reason' in signal && signal.reason !== undefined
    ? signal.reason
    : createDomError('The operation was aborted.', 'AbortError')
}

export function throwIfAborted(signal?: AbortSignal | null): void {
  if (!signal?.aborted) return
  throw abortReason(signal)
}

export function createTimeoutSignal(ms: number): AbortSignal {
  const ctor = typeof AbortSignal !== 'undefined' ? (AbortSignal as AbortSignalConstructorLike) : undefined
  if (typeof ctor?.timeout === 'function') return ctor.timeout(ms)

  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(createDomError('signal timed out', 'TimeoutError'))
  }, ms)
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof (timer as { unref?: () => void }).unref === 'function') {
    ;(timer as { unref: () => void }).unref()
  }
  return controller.signal
}

export function combineAbortSignals(signals: ReadonlyArray<AbortSignal | null | undefined>): AbortSignal {
  const active = signals.filter((signal): signal is AbortSignal => signal != null)
  if (active.length === 0) return new AbortController().signal
  if (active.length === 1) return active[0]

  const ctor = typeof AbortSignal !== 'undefined' ? (AbortSignal as AbortSignalConstructorLike) : undefined
  if (typeof ctor?.any === 'function') return ctor.any(active)

  const controller = new AbortController()
  for (const signal of active) {
    if (signal.aborted) {
      controller.abort(abortReason(signal))
      return controller.signal
    }
  }

  const listeners: Array<[AbortSignal, () => void]> = []
  const cleanup = () => {
    for (const [signal, listener] of listeners) {
      signal.removeEventListener('abort', listener)
    }
    listeners.length = 0
  }

  for (const signal of active) {
    const onAbort = () => {
      cleanup()
      controller.abort(abortReason(signal))
    }
    listeners.push([signal, onAbort])
    signal.addEventListener('abort', onAbort, { once: true })
  }
  return controller.signal
}

/**
 * Polyfills AbortSignal.prototype.throwIfAborted (Chromium 100),
 * AbortSignal.timeout (Chromium 103), and AbortSignal.any (Chromium 116)
 * for legacy Android / Huawei HarmonyOS WebView and ArkWeb 114 runtimes.
 */
export function installAbortSignalPolyfills(target: typeof globalThis = globalThis): void {
  const ctor = target.AbortSignal as AbortSignalConstructorLike | undefined
  const Controller = target.AbortController
  if (!ctor || typeof Controller !== 'function') return

  if (ctor.prototype && typeof ctor.prototype.throwIfAborted !== 'function') {
    Object.defineProperty(ctor.prototype, 'throwIfAborted', {
      configurable: true,
      writable: true,
      value: function throwIfAbortedPolyfill(this: AbortSignal) {
        if (this.aborted) throw abortReason(this)
      },
    })
  }

  if (typeof ctor.timeout !== 'function') {
    Object.defineProperty(ctor, 'timeout', {
      configurable: true,
      writable: true,
      value: function timeoutPolyfill(ms: number): AbortSignal {
        const controller = new Controller()
        const timer = setTimeout(() => {
          controller.abort(createDomError('signal timed out', 'TimeoutError'))
        }, ms)
        if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof (timer as { unref?: () => void }).unref === 'function') {
          ;(timer as { unref: () => void }).unref()
        }
        return controller.signal
      },
    })
  }

  if (typeof ctor.any !== 'function') {
    Object.defineProperty(ctor, 'any', {
      configurable: true,
      writable: true,
      value: function anyPolyfill(signals: Iterable<AbortSignal>): AbortSignal {
        const list = Array.from(signals)
        const controller = new Controller()
        for (const signal of list) {
          if (signal.aborted) {
            controller.abort(abortReason(signal))
            return controller.signal
          }
        }
        const listeners: Array<[AbortSignal, () => void]> = []
        const cleanup = () => {
          for (const [signal, listener] of listeners) {
            signal.removeEventListener('abort', listener)
          }
          listeners.length = 0
        }
        for (const signal of list) {
          const onAbort = () => {
            cleanup()
            controller.abort(abortReason(signal))
          }
          listeners.push([signal, onAbort])
          signal.addEventListener('abort', onAbort, { once: true })
        }
        return controller.signal
      },
    })
  }
}

installAbortSignalPolyfills()
