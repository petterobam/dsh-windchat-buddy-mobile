import { afterEach, describe, expect, it, vi } from 'vitest'
import { ControlRouteUnavailableError } from '../src/client/control-result.js'
import { createRemotePluginOptions } from '../src/client/settings.js'
import { createHostPairingPanel, pairingFailureMessage } from '../src/client/pairing.js'
import type { ClientReact, PluginSettingsView } from '../src/client/types.js'

function createTestHarness() {
  let stateSlots: any[] = []
  let stateIndex = 0
  let prevDeps: any[][] = []
  let effectCleanups: (((() => void) | void))[] = []
  let effectIndex = 0

  const React: ClientReact = {
    Fragment: Symbol('Fragment'),
    createElement(type: any, props: any, ...children: any[]) {
      return { type, props: props || {}, children }
    },
    useEffect(effect: any, deps?: any[]) {
      const slot = effectIndex++
      const oldDeps = prevDeps[slot]
      const hasChanged = !oldDeps || !deps || deps.some((d, i) => !Object.is(d, oldDeps[i]))
      if (hasChanged) {
        if (typeof effectCleanups[slot] === 'function') {
          effectCleanups[slot]!()
        }
        prevDeps[slot] = deps || []
        effectCleanups[slot] = effect()
      }
    },
    useCallback(cb: any) { return cb },
    useMemo(factory: any) { return factory() },
    useRef(initial: any) {
      const slot = stateIndex++
      if (stateSlots[slot] === undefined) stateSlots[slot] = { current: initial }
      return stateSlots[slot]
    },
    useState(initial: any) {
      const slot = stateIndex++
      if (stateSlots[slot] === undefined) {
        stateSlots[slot] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (val: any) => {
        stateSlots[slot] = typeof val === 'function' ? val(stateSlots[slot]) : val
      }
      return [stateSlots[slot], setState]
    },
    useSyncExternalStore(subscribe: any, getSnapshot: any) {
      return typeof getSnapshot === 'function' ? getSnapshot() : undefined
    },
  }

  const unmount = () => {
    for (const cleanup of effectCleanups) {
      if (typeof cleanup === 'function') cleanup()
    }
    effectCleanups = []
  }

  const resetRender = () => {
    stateIndex = 0
    effectIndex = 0
  }

  return { React, resetRender, unmount }
}

const findElement = (node: any, predicate: (n: any) => boolean): any => {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  if (node.children || Array.isArray(node)) {
    for (const child of Array.isArray(node) ? node : node.children) {
      const found = findElement(child, predicate)
      if (found) return found
    }
  }
  return null
}

const waitForElement = async (renderFn: () => any, predicate: (n: any) => boolean, timeoutMs = 4000): Promise<{ tree: any; el: any }> => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const tree = renderFn()
    const el = findElement(tree, predicate)
    if (el) return { tree, el }
    await new Promise(r => setTimeout(r, 25))
  }
  const tree = renderFn()
  return { tree, el: findElement(tree, predicate) }
}

describe('pairing failure diagnostics', () => {
  it('maps ownership conflicts and retains safe server codes', () => {
    const t = (key: string) => key
    expect(pairingFailureMessage({
      code: 'CONTROL_FAILED',
      details: { remoteCode: 'DEVICE_OWNERSHIP_REQUIRED' },
    }, t)).toBe('pairingOwnershipRequired')
    expect(pairingFailureMessage({
      code: 'CONTROL_FAILED',
      details: { remoteCode: 'PAIRING_ATTEMPT_USED' },
    }, t)).toBe('pairingError\nPAIRING_ATTEMPT_USED')
    expect(pairingFailureMessage(new Error('pairing result unknown'), t)).toBe('pairing result unknown')
  })
})

describe('pairing-only settings UI', () => {
  it('shows only the 有风 Buddy Mobile tab even when other login providers are advertised', async () => {
    const { React, resetRender, unmount } = createTestHarness()
    vi.stubGlobal('window', {
      requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      setInterval: vi.fn(), clearInterval: vi.fn(),
    })
    vi.stubGlobal('document', { documentElement: { classList: { toggle: vi.fn(), remove: vi.fn() } } })
    const control = vi.fn(async (endpoint: string) => {
      if (endpoint === 'settings.get') {
        return {
          config: { serverUrl: 'https://dsh.r2049.cn' },
          deviceName: 'test-device',
          writable: true,
          applies: 'live',
          associations: {},
        } as PluginSettingsView
      }
      if (endpoint === 'status') {
        return { mode: 'local', available: true, serverUrl: 'https://dsh.r2049.cn', hostAuthorizationAvailable: true, clientAuthRequired: true }
      }
      if (endpoint === 'client.account.providers') {
        return [
          { id: 'zhihu', displayName: '知乎', devicePairing: true, qrStartUrl: 'https://example.com/zhihu' },
          { id: 'github', displayName: 'GitHub', qrStartUrl: 'https://example.com/github' },
          { id: 'google', displayName: 'Google', qrStartUrl: 'https://example.com/google' },
          { id: 'qq', displayName: 'QQ', qrStartUrl: 'https://example.com/qq' },
        ]
      }
      return {}
    })
    const statusFeed = { subscribe: vi.fn(() => () => {}), close: vi.fn(), getSnapshot: () => undefined } as any
    const Component = createRemotePluginOptions(React) as any
    const render = () => {
      resetRender()
      return Component({ control, statusFeed, t: (k: string) => k, view: 'page' })
    }
    try {
      render()
      await new Promise(r => setTimeout(r, 20))
      let tree = render()
      const toggle = findElement(tree, (node: any) => node.props?.['aria-controls'] === 'dsh-remote-inline-signin')
      toggle.props.onClick()
      tree = render()
      await new Promise(r => setTimeout(r, 20))
      tree = render()
      const tabs: any[] = []
      const visit = (node: any): void => {
        if (!node || typeof node !== 'object') return
        if (node.props?.role === 'tab') tabs.push(node)
        for (const child of node.children ?? []) visit(child)
      }
      visit(tree)
      expect(tabs.map(tab => tab.children[0])).toEqual(['pairingLoginTab'])
      expect(findElement(tree, (node: any) => node.props?.id === 'dsh-remote-settings-device-pairing-panel')).not.toBeNull()
    } finally {
      unmount()
      vi.unstubAllGlobals()
    }
  })
})

it('recovers a missing settings route while Host status stays online', async () => {
  const { React, resetRender, unmount } = createTestHarness()
  const status = { mode: 'local', host: { online: true } }
  const statusFeed = {
    getSnapshot: () => status,
    subscribe(listener: (value: typeof status) => void) { listener(status); return () => {} },
  }
  let available = false
  const control = vi.fn(async (endpoint: string) => {
    if (endpoint === 'status') return status
    if (endpoint !== 'settings.get') throw new Error('Unexpected endpoint')
    if (!available) throw new ControlRouteUnavailableError('route unavailable')
    return { config: {}, writable: true, associations: { host: {} } }
  })
  const Component = createRemotePluginOptions(React) as any
  const render = () => {
    resetRender()
    return Component({ control, statusFeed, t: (key: string) => key, view: 'page' })
  }
  vi.useFakeTimers()
  try {
    render()
    await vi.advanceTimersByTimeAsync(0)
    const warning = (node: any) => node.children?.includes('remoteControlUnavailable')
    expect(findElement(render(), warning)).toBeTruthy()
    await vi.advanceTimersByTimeAsync(1000)
    expect(findElement(render(), warning)).toBeTruthy()
    available = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(findElement(render(), warning)).toBeNull()
    expect(findElement(render(), node => node.children?.includes('allowControlCurrentDevice'))).toBeTruthy()
    const reads = control.mock.calls.length
    await vi.advanceTimersByTimeAsync(30000)
    expect(control).toHaveBeenCalledTimes(reads)
  } finally {
    unmount()
    vi.useRealTimers()
  }
})

describe('HostPairingPanel completion and polling lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('hydrates once when idle, stops polling in completed state, keeps pairingDone across disabled toggles, and retries failed onComplete', async () => {
    vi.useFakeTimers()
    const { React, resetRender, unmount } = createTestHarness()
    let statusCalls = 0
    let state: 'idle' | 'created' | 'claimed' | 'completed' = 'idle'
    const session = {
      sessionId: '019a0000-0000-7000-8000-000000000099',
      expiresAt: Date.now() + 180_000,
      serverUrl: 'https://dsh.r2049.cn',
      hostFingerprint: 'host-fp',
      canRetry: false,
      localSaved: false,
    }
    const control = vi.fn(async (endpoint: string) => {
      if (endpoint === 'host.pairing.status') {
        statusCalls += 1
        if (state === 'idle' || state === 'completed') return undefined
        if (state === 'created') return { ...session, state: 'created', qrPayload: 'https://dsh.r2049.cn/pair#v1.abc' }
        return { ...session, state: 'claimed', mobile: { deviceId: 'phone-1', name: 'Pixel', fingerprint: 'phone-fp' } }
      }
      if (endpoint === 'host.pairing.start') {
        state = 'created'
        return { ...session, state: 'created', qrPayload: 'https://dsh.r2049.cn/pair#v1.abc' }
      }
      if (endpoint === 'host.pairing.confirm') {
        state = 'completed'
        return {
          ...session,
          state: 'completed',
          localSaved: true,
          mobile: { deviceId: 'phone-1', name: 'Pixel', fingerprint: 'phone-fp' },
        }
      }
      return undefined
    })

    let failComplete = true
    const onComplete = vi.fn(async () => {
      if (failComplete) throw new Error('refresh failed')
    })

    let disabled = false
    const Panel = createHostPairingPanel(React) as any
    const render = () => {
      resetRender()
      return Panel({
        control,
        serverUrl: 'https://dsh.r2049.cn',
        disabled,
        t: (k: string) => k,
        onComplete,
      })
    }

    try {
      let tree = render()
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      expect(statusCalls).toBe(1)
      expect(findElement(tree, (n: any) => n.props?.className === 'dshRemotePairingInstructionPrimary')?.children).toContain('pairingHint')
      const startBtn = findElement(tree, (n: any) => n.type === 'button' && n.children?.includes('pairingStart'))
      expect(startBtn).not.toBeNull()

      await vi.advanceTimersByTimeAsync(6000)
      expect(statusCalls).toBe(1)

      startBtn.props.onClick()
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      state = 'claimed'
      await vi.advanceTimersByTimeAsync(2500)
      tree = render()
      expect(statusCalls).toBe(2)

      const codeInput = findElement(tree, (n: any) => n.type === 'input' && n.props?.maxLength === 8)
      codeInput.props.onChange({ target: { value: '12345678' } })
      tree = render()
      const codeForm = findElement(tree, (n: any) => n.type === 'form' && n.props?.className === 'dshRemotePairingCodeForm')
      codeForm.props.onSubmit({ preventDefault() {}, nativeEvent: { isTrusted: true } })
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      expect(onComplete).toHaveBeenCalledTimes(1)
      expect(findElement(tree, (n: any) => n.props?.className === 'dshRemotePairingInstructionPrimary')?.children).toContain('pairingComplete')
      expect(findElement(tree, (n: any) => n.props?.role === 'alert')?.children).toContain('refresh failed')
      expect(findElement(tree, (n: any) => n.type === 'button' && n.children?.includes('pairingStart'))).toBeNull()
      const doneBtn = findElement(tree, (n: any) => n.type === 'button' && n.children?.includes('pairingDone'))
      expect(doneBtn).not.toBeNull()

      const statusAtComplete = statusCalls
      disabled = true
      tree = render()
      disabled = false
      tree = render()
      await vi.advanceTimersByTimeAsync(6000)
      tree = render()
      expect(statusCalls).toBe(statusAtComplete)
      expect(findElement(tree, (n: any) => n.props?.className === 'dshRemotePairingInstructionPrimary')?.children).toContain('pairingComplete')

      failComplete = false
      findElement(tree, (n: any) => n.type === 'button' && n.children?.includes('pairingDone')).props.onClick()
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      expect(onComplete).toHaveBeenCalledTimes(2)
      expect(findElement(tree, (n: any) => n.props?.className === 'dshRemotePairingInstructionPrimary')?.children).toContain('pairingHint')
      expect(findElement(tree, (n: any) => n.type === 'button' && n.children?.includes('pairingStart'))).not.toBeNull()
      expect(findElement(tree, (n: any) => n.props?.role === 'alert')).toBeNull()
    } finally {
      unmount()
    }
  })

  it('coalesces pairingDone with an in-flight auto onComplete and drops stale rejection after reset', async () => {
    vi.useFakeTimers()
    const { React, resetRender, unmount } = createTestHarness()
    let rejectFirst!: (reason?: unknown) => void
    let resolveSecond!: () => void
    let call = 0
    const onComplete = vi.fn(() => {
      call += 1
      if (call === 1) return new Promise<void>((_, reject) => { rejectFirst = reject })
      return new Promise<void>((resolve) => { resolveSecond = resolve })
    })
    const session = {
      sessionId: '019a0000-0000-7000-8000-000000000100',
      expiresAt: Date.now() + 180_000,
      serverUrl: 'https://dsh.r2049.cn',
      hostFingerprint: 'host-fp',
      canRetry: false,
      localSaved: false,
    }
    const control = vi.fn(async (endpoint: string) => {
      if (endpoint === 'host.pairing.status') return { ...session, state: 'claimed', mobile: { deviceId: 'phone-1', name: 'Pixel', fingerprint: 'phone-fp' } }
      return { ...session, state: 'completed', localSaved: true, mobile: { deviceId: 'phone-1', name: 'Pixel', fingerprint: 'phone-fp' } }
    })
    const Panel = createHostPairingPanel(React) as any
    const render = () => {
      resetRender()
      return Panel({ control, serverUrl: 'https://dsh.r2049.cn', disabled: false, t: (k: string) => k, onComplete })
    }
    try {
      let tree = render()
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      const codeInput = findElement(tree, (n: any) => n.type === 'input' && n.props?.maxLength === 8)
      codeInput.props.onChange({ target: { value: '12345678' } })
      tree = render()
      findElement(tree, (n: any) => n.type === 'form' && n.props?.className === 'dshRemotePairingCodeForm').props.onSubmit({
        preventDefault() {}, nativeEvent: { isTrusted: true },
      })
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      expect(onComplete).toHaveBeenCalledTimes(1)

      findElement(tree, (n: any) => n.type === 'button' && n.children?.includes('pairingDone')).props.onClick()
      await vi.advanceTimersByTimeAsync(0)
      expect(onComplete).toHaveBeenCalledTimes(1)

      rejectFirst(new Error('late auto error'))
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      expect(findElement(tree, (n: any) => n.props?.role === 'alert')?.children).toContain('late auto error')

      findElement(tree, (n: any) => n.type === 'button' && n.children?.includes('pairingDone')).props.onClick()
      expect(onComplete).toHaveBeenCalledTimes(2)
      resolveSecond()
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      expect(findElement(tree, (n: any) => n.props?.className === 'dshRemotePairingInstructionPrimary')?.children).toContain('pairingHint')
      expect(findElement(tree, (n: any) => n.props?.role === 'alert')).toBeNull()
    } finally {
      unmount()
    }
  })

  it('dismisses a completed pairing without running the completion side effect twice', async () => {
    vi.useFakeTimers()
    const { React, resetRender, unmount } = createTestHarness()
    const session = {
      sessionId: '019a0000-0000-7000-8000-000000000102',
      expiresAt: Date.now() + 180_000,
      serverUrl: 'https://dsh.r2049.cn',
      hostFingerprint: 'host-fp',
      canRetry: false,
      localSaved: false,
    }
    let state: 'idle' | 'created' | 'claimed' | 'completed' = 'idle'
    const control = vi.fn(async (endpoint: string) => {
      if (endpoint === 'host.pairing.status') {
        if (state === 'idle' || state === 'completed') return undefined
        if (state === 'created') return { ...session, state: 'created', qrPayload: 'https://dsh.r2049.cn/pair#v1.abc' }
        return { ...session, state: 'claimed', mobile: { deviceId: 'phone-1', name: 'Pixel', fingerprint: 'phone-fp' } }
      }
      if (endpoint === 'host.pairing.start') {
        state = 'created'
        return { ...session, state: 'created', qrPayload: 'https://dsh.r2049.cn/pair#v1.abc' }
      }
      if (endpoint === 'host.pairing.confirm') {
        state = 'completed'
        return {
          ...session,
          state: 'completed',
          localSaved: true,
          mobile: { deviceId: 'phone-1', name: 'Pixel', fingerprint: 'phone-fp' },
        }
      }
      return undefined
    })
    const onComplete = vi.fn()
    const onDismiss = vi.fn()
    const Panel = createHostPairingPanel(React) as any
    const render = () => {
      resetRender()
      return Panel({
        control,
        serverUrl: 'https://dsh.r2049.cn',
        disabled: false,
        t: (k: string) => k,
        onComplete,
        onDismiss,
      })
    }
    try {
      let tree = render()
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      const startButton = findElement(tree, (n: any) => n.type === 'button' && n.children?.includes('pairingStart'))
      expect(startButton).not.toBeNull()
      startButton.props.onClick()
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      state = 'claimed'
      await vi.advanceTimersByTimeAsync(2500)
      tree = render()
      const codeInput = findElement(tree, (n: any) => n.type === 'input' && n.props?.maxLength === 8)
      codeInput.props.onChange({ target: { value: '12345678' } })
      tree = render()
      findElement(tree, (n: any) => n.type === 'form' && n.props?.className === 'dshRemotePairingCodeForm').props.onSubmit({
        preventDefault() {}, nativeEvent: { isTrusted: true },
      })
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      expect(onComplete).toHaveBeenCalledTimes(1)
      expect(onComplete.mock.calls[0]![0]).toMatchObject({ state: 'completed', localSaved: true })
      findElement(tree, (n: any) => n.type === 'button' && n.children?.includes('pairingDone')).props.onClick()
      await vi.advanceTimersByTimeAsync(0)
      tree = render()
      expect(onComplete).toHaveBeenCalledTimes(1)
      expect(onDismiss).toHaveBeenCalledTimes(1)
      expect(findElement(tree, (n: any) => n.props?.className === 'dshRemotePairingInstructionPrimary')?.children).toContain('pairingHint')
    } finally {
      unmount()
    }
  })

  it('passes a Host Share id only when starting a share invitation', async () => {
    vi.useFakeTimers()
    const { React, resetRender, unmount } = createTestHarness()
    const payloads: unknown[] = []
    const session = {
      sessionId: '019a0000-0000-7000-8000-000000000101',
      expiresAt: Date.now() + 180_000,
      serverUrl: 'https://dsh.r2049.cn',
      hostFingerprint: 'host-fp',
      canRetry: false,
      localSaved: false,
    }
    const control = vi.fn(async (endpoint: string, payload?: unknown) => {
      if (endpoint === 'host.pairing.status') return undefined
      if (endpoint === 'host.pairing.start') {
        payloads.push(payload)
        return { ...session, state: 'created', mode: 'host_share', shareId: 'share-01', accessVersion: 1, qrPayload: 'https://dsh.r2049.cn/pair#v1.abc' }
      }
      return undefined
    })
    const Panel = createHostPairingPanel(React) as any
    try {
      let tree = Panel({ control, serverUrl: 'https://dsh.r2049.cn', disabled: false, t: (k: string) => k, shareId: 'share-01', onComplete: vi.fn() })
      await vi.advanceTimersByTimeAsync(0)
      tree = Panel({ control, serverUrl: 'https://dsh.r2049.cn', disabled: false, t: (k: string) => k, shareId: 'share-01', onComplete: vi.fn() })
      findElement(tree, (n: any) => n.type === 'button' && n.children?.includes('pairingStart')).props.onClick()
      await vi.advanceTimersByTimeAsync(0)
      expect(payloads).toEqual([{ shareId: 'share-01' }])
    } finally {
      unmount()
      resetRender()
    }
  })
})
