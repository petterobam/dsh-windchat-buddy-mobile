import { describe, expect, it, vi } from 'vitest'
import {
  CollaborationLeaseError,
  CollaborationLeaseRegistry,
  type CollaborationLeaseEvent,
  type CollaborationLeaseHolder,
} from '../src/collaboration-lease-registry.js'

const alice: CollaborationLeaseHolder = {
  connectionId: 'connection-alice',
  deviceId: 'phone-alice',
  membershipId: 'membership-alice',
  displayName: 'Alice',
}
const bob: CollaborationLeaseHolder = {
  connectionId: 'connection-bob',
  deviceId: 'phone-bob',
  membershipId: 'membership-bob',
  displayName: 'Bob',
}

function registry(
  now: () => number,
  onChange?: (event: CollaborationLeaseEvent) => void,
  extra: { maxActiveLeases?: number } = {},
) {
  let id = 0
  return new CollaborationLeaseRegistry({ now, createId: () => `lease-${++id}`, onChange, ...extra })
}

describe('CollaborationLeaseRegistry', () => {
  it('allows exactly one writer per session and fences stale generations', () => {
    let now = 1_000
    const leases = registry(() => now)
    const first = leases.acquire({
      resource: 'session-turn', resourceId: 'session-1', holder: alice, expectedGeneration: 0,
    })
    expect(first).toMatchObject({ generation: 1, state: 'active', holder: alice })

    expect(() => leases.acquire({
      resource: 'session-turn', resourceId: 'session-1', holder: bob, expectedGeneration: 1,
    })).toThrowError(expect.objectContaining({ code: 'SESSION_LEASE_OWNED' }))

    const renewed = leases.renew(first.leaseId, alice, 2_000)
    expect(renewed.expiresAt).toBe(3_000)
    expect(() => leases.renew(first.leaseId, bob)).toThrowError(expect.objectContaining({ code: 'INVALID_LEASE' }))

    now = 1_500
    leases.release(first.leaseId, alice)
    expect(() => leases.acquire({
      resource: 'session-turn', resourceId: 'session-1', holder: bob, expectedGeneration: 0,
    })).toThrowError(expect.objectContaining({ code: 'SESSION_LEASE_EXPIRED' }))

    const second = leases.acquire({
      resource: 'session-turn', resourceId: 'session-1', holder: bob, expectedGeneration: 1,
    })
    expect(second.generation).toBe(2)
    expect(second.leaseId).not.toBe(first.leaseId)
  })

  it('keeps resources independent and expires leases lazily', () => {
    let now = 10
    const leases = registry(() => now)
    const one = leases.acquire({
      resource: 'session-turn', resourceId: 'session-1', holder: alice, expectedGeneration: 0, ttlMs: 100,
    })
    const two = leases.acquire({
      resource: 'session-turn', resourceId: 'session-2', holder: bob, expectedGeneration: 0, ttlMs: 1_000,
    })
    expect(one.generation).toBe(1)
    expect(two.generation).toBe(1)

    now = 111
    expect(leases.generation('session-turn', 'session-1')).toBe(1)
    expect(leases.active('session-turn', 'session-1')).toEqual([])
    expect(() => leases.assertActive(one.leaseId, one.generation)).toThrowError(
      expect.objectContaining({ code: 'SESSION_LEASE_EXPIRED' }),
    )
    expect(leases.active('session-turn', 'session-2')).toHaveLength(1)
  })

  it('gives a disconnected turn holder a short grace window', () => {
    let now = 0
    const leases = registry(() => now)
    const lease = leases.acquire({
      resource: 'session-turn', resourceId: 'session-1', holder: alice, expectedGeneration: 0, ttlMs: 60_000,
    })
    expect(leases.holderDisconnected(alice)).toHaveLength(1)
    expect(leases.active('session-turn', 'session-1')[0]).toMatchObject({ disconnectedAt: 0, expiresAt: 30_000 })

    now = 29_999
    expect(leases.active('session-turn', 'session-1')).toHaveLength(1)
    now = 30_000
    expect(leases.active('session-turn', 'session-1')).toEqual([])
    expect(() => leases.assertActive(lease.leaseId, lease.generation)).toThrowError(
      expect.objectContaining({ code: 'SESSION_LEASE_EXPIRED' }),
    )
  })

  it('releases terminal leases immediately and uses terminal-specific errors', () => {
    let now = 0
    const leases = registry(() => now)
    const lease = leases.acquire({
      resource: 'terminal-input', resourceId: 'terminal-1', holder: alice, expectedGeneration: 0, ttlMs: 5_000,
    })
    expect(() => leases.acquire({
      resource: 'terminal-input', resourceId: 'terminal-1', holder: bob, expectedGeneration: 1,
    })).toThrowError(expect.objectContaining({ code: 'TERMINAL_LEASE_REQUIRED' }))

    now = 1
    leases.holderDisconnected(alice, lease.leaseId)
    expect(leases.active('terminal-input', 'terminal-1')).toEqual([])
    expect(leases.acquire({
      resource: 'terminal-input', resourceId: 'terminal-1', holder: bob, expectedGeneration: 1,
    }).generation).toBe(2)
  })

  it('enforces the active lease limit and emits typed events', () => {
    let now = 0
    const events = vi.fn()
    const leases = registry(() => now, events, { maxActiveLeases: 1 })
    leases.acquire({
      resource: 'session-turn', resourceId: 'session-1', holder: alice, expectedGeneration: 0, ttlMs: 100,
    })
    expect(() => leases.acquire({
      resource: 'session-turn', resourceId: 'session-2', holder: bob, expectedGeneration: 0,
    })).toThrowError(expect.objectContaining({ code: 'SESSION_LEASE_REQUIRED' }))

    now = 100
    expect(leases.active()).toEqual([])
    expect(events.mock.calls.map(([event]) => event.type)).toEqual(['lease.acquired', 'lease.expired'])
  })

  it('requires authenticated holder identity', () => {
    const leases = registry(() => 0)
    expect(() => leases.acquire({
      resource: 'session-turn', resourceId: 'session-1',
      holder: { connectionId: '', deviceId: 'phone' }, expectedGeneration: 0,
    })).toThrowError(expect.objectContaining({ code: 'INVALID_LEASE' }))
    expect(() => leases.acquire({
      resource: 'session-turn', resourceId: 'session-1', holder: alice, expectedGeneration: -1,
    })).toThrowError(expect.objectContaining({ code: 'INVALID_LEASE' }))
  })

  it('interrupts before transferring a turn lease to the takeover holder', async () => {
    let now = 1_000
    const events = vi.fn()
    const leases = registry(() => now, events)
    const current = leases.acquire({
      resource: 'session-turn', resourceId: 'session-1', holder: alice, expectedGeneration: 0,
    })
    const interrupt = vi.fn(async () => undefined)
    const taken = await leases.takeover(current.leaseId, current.generation, bob, interrupt)
    expect(interrupt).toHaveBeenCalledOnce()
    expect(taken).toMatchObject({ generation: 2, holder: bob, state: 'active' })
    expect(leases.active('session-turn', 'session-1')).toHaveLength(1)
    expect(events.mock.calls.map(([event]) => event.type)).toEqual([
      'lease.acquired', 'lease.takeover-pending', 'lease.released', 'lease.acquired',
    ])
  })

  it('restores the current lease when takeover interruption fails', async () => {
    const leases = registry(() => 0)
    const current = leases.acquire({
      resource: 'session-turn', resourceId: 'session-1', holder: alice, expectedGeneration: 0,
    })
    await expect(leases.takeover(current.leaseId, current.generation, bob, async () => {
      throw new Error('interrupt failed')
    })).rejects.toThrow('interrupt failed')
    expect(leases.active('session-turn', 'session-1')[0]).toMatchObject({ leaseId: current.leaseId, state: 'active' })
    expect(leases.generation('session-turn', 'session-1')).toBe(1)
  })
})
