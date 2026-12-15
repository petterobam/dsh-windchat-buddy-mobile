import { afterEach, expect, it, vi } from 'vitest'
import { createHostSharePanel } from '../src/client/host-shares.js'
import type { ClientReact } from '../src/client/types.js'

function harness() {
  let stateSlots: any[] = []
  let stateIndex = 0
  let prevDeps: any[][] = []
  let cleanups: Array<(() => void) | void> = []
  let effectIndex = 0
  const React: ClientReact = {
    Fragment: Symbol('Fragment'),
    createElement(type: any, props: any, ...children: any[]) { return { type, props: props || {}, children } },
    useEffect(effect: any, deps?: any[]) {
      const slot = effectIndex++
      const old = prevDeps[slot]
      if (!old || !deps || deps.some((value, index) => !Object.is(value, old[index]))) {
        if (typeof cleanups[slot] === 'function') cleanups[slot]!()
        prevDeps[slot] = deps || []
        cleanups[slot] = effect()
      }
    },
    useCallback(callback: any) { return callback },
    useMemo(factory: any) { return factory() },
    useRef(initial: any) {
      const slot = stateIndex++
      return stateSlots[slot] ??= { current: initial }
    },
    useState(initial: any) {
      const slot = stateIndex++
      if (stateSlots[slot] === undefined) stateSlots[slot] = typeof initial === 'function' ? initial() : initial
      return [stateSlots[slot], (value: any) => { stateSlots[slot] = typeof value === 'function' ? value(stateSlots[slot]) : value }]
    },
    useSyncExternalStore(_subscribe: any, getSnapshot: any) { return getSnapshot() },
  }
  return {
    React,
    reset() { stateIndex = 0; effectIndex = 0 },
    unmount() { for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup() },
  }
}

function find(node: any, predicate: (node: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of node.children || []) {
    const match = find(child, predicate)
    if (match) return match
  }
  return null
}

afterEach(() => vi.useRealTimers())

it('creates, lists and revokes a Host Share from the desktop panel', async () => {
  vi.useFakeTimers()
  const { React, reset, unmount } = harness()
  const base = {
    id: 'share-01', ownerUserId: 'owner-1', hostDeviceId: 'host-1', guestUserId: 'guest-1',
    workspaceId: 'workspace-1', workspaceName: 'Workspace One', access: { observe: true, prompt: false },
    scopeDigest: 'scope-1', accessVersion: 1, status: 'active' as const, maxDevices: 1,
    createdAt: 1, updatedAt: 1,
  }
  let shares: any[] = []
  const calls: Array<{ endpoint: string; payload: unknown }> = []
  const control = vi.fn(async (endpoint: string, payload?: unknown) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'host.shares.list') return shares.length === 0 ? shares : [...shares, ...shares]
    if (endpoint === 'host.workspaces.list') return [{ workspaceId: 'workspace-1', path: '/tmp/workspace-1', title: 'Workspace One' }]
    if (endpoint === 'host.shares.create') {
      shares = [base]
      return shares
    }
    if (endpoint === 'host.shares.revoke') {
      shares = [{ ...base, status: 'revoked', accessVersion: 2 }]
      return shares
    }
    if (endpoint === 'host.pairing.status') return undefined
    if (endpoint === 'host.pairing.start') return {
      sessionId: 'pairing-share-01', state: 'created', expiresAt: Date.now() + 180_000,
      serverUrl: 'https://dsh.test', hostFingerprint: 'host-fingerprint', mode: 'host_share',
      shareId: 'share-01', accessVersion: 1, canRetry: false, localSaved: false,
    }
    return undefined
  })
  const Panel = createHostSharePanel(React) as any
  const render = () => {
    reset()
    return Panel({ control, serverUrl: 'https://dsh.test', disabled: false, t: (key: string) => key })
  }
  try {
    let tree = render()
    await vi.advanceTimersByTimeAsync(0)
    tree = render()
    await vi.advanceTimersByTimeAsync(0)
    tree = render()
    const textInputs = [] as any[]
    const walk = (node: any): void => {
      if (!node || typeof node !== 'object') return
      if (node.type === 'input' && node.props?.type === 'text') textInputs.push(node)
      for (const child of node.children || []) walk(child)
    }
    walk(tree)
    textInputs[0].props.onChange({ target: { value: 'Workspace One' } })
    tree = render()
    find(tree, node => node.type === 'button' && node.children?.includes('hostSharesCreate')).props.onClick()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.find(call => call.endpoint === 'host.shares.create')?.payload).toMatchObject({
      requestId: expect.any(String),
      workspaceId: 'workspace-1', workspaceName: 'Workspace One', maxDevices: 1,
      access: { observe: true, prompt: false, editFiles: false },
    })
    tree = render()
    await vi.advanceTimersByTimeAsync(0)
    tree = render()
    await vi.advanceTimersByTimeAsync(0)
    tree = render()

    const shareRows: any[] = []
    const countRows = (node: any): void => {
      if (!node || typeof node !== 'object') return
      if (node.props?.className === 'dshRemoteHostShareRow') shareRows.push(node)
      for (const child of node.children || []) countRows(child)
    }
    countRows(tree)
    expect(shareRows).toHaveLength(1)

    tree = render()
    find(tree, node => node.type === 'button' && node.children?.includes('hostSharesRevoke')).props.onClick()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toContainEqual({ endpoint: 'host.shares.revoke', payload: { shareId: 'share-01' } })
  } finally {
    unmount()
  }
})
