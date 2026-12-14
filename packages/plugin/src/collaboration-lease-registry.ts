import { randomUUID } from 'node:crypto'
import type { CollaborationLeaseHolder, CollaborationLeaseResource } from '@dsh-remote/protocol'

export type { CollaborationLeaseHolder, CollaborationLeaseResource } from '@dsh-remote/protocol'
export type CollaborationLeaseState = 'active' | 'interrupting' | 'expired' | 'released'

export interface CollaborationLease {
  leaseId: string
  generation: number
  resource: CollaborationLeaseResource
  resourceId: string
  holder: CollaborationLeaseHolder
  state: CollaborationLeaseState
  acquiredAt: number
  expiresAt: number
  renewable: boolean
  disconnectedAt?: number
}

export interface AcquireCollaborationLeaseInput {
  resource: CollaborationLeaseResource
  resourceId: string
  holder: CollaborationLeaseHolder
  /** 0 for a resource that has never been leased; otherwise the released lease generation. */
  expectedGeneration: number
  ttlMs?: number
  renewable?: boolean
}

type CollaborationLeaseEventData =
  | { type: 'lease.acquired'; lease: CollaborationLease }
  | { type: 'lease.renewed'; lease: CollaborationLease }
  | { type: 'lease.released'; lease: CollaborationLease }
  | { type: 'lease.expired'; lease: CollaborationLease }
  | { type: 'lease.holder-disconnected'; lease: CollaborationLease }
  | { type: 'lease.takeover-pending'; lease: CollaborationLease }
  | { type: 'lease.takeover-cancelled'; lease: CollaborationLease }
export type CollaborationLeaseEvent = CollaborationLeaseEventData & { revision: number }

export type CollaborationLeaseErrorCode =
  | 'SESSION_LEASE_REQUIRED'
  | 'SESSION_LEASE_OWNED'
  | 'SESSION_LEASE_EXPIRED'
  | 'SESSION_LEASE_TAKEOVER_PENDING'
  | 'TERMINAL_LEASE_REQUIRED'
  | 'INVALID_LEASE'

export class CollaborationLeaseError extends Error {
  constructor(readonly code: CollaborationLeaseErrorCode, message: string) {
    super(message)
    this.name = 'CollaborationLeaseError'
  }
}

export interface CollaborationPeerRoute {
  leases: CollaborationLeaseRegistry
  holder: CollaborationLeaseHolder
  peerCount: () => number
  publishEvent: (event: unknown) => Promise<void>
  peers: () => CollaborationLeaseHolder[]
  takeoverTurn: (sessionId: string) => Promise<void>
}

export interface CollaborationMutationAuthorizationRequest {
  method: string
  params: unknown
  collaborationLease?: { leaseId: string; generation: number }
}

export interface CollaborationResourceState {
  resource: CollaborationLeaseResource
  resourceId: string
  generation: number
}

export interface CollaborationLeaseRegistryOptions {
  now?: () => number
  createId?: () => string
  defaultTurnTtlMs?: number
  defaultTerminalTtlMs?: number
  disconnectGraceMs?: number
  maxActiveLeases?: number
  onChange?: (event: CollaborationLeaseEvent) => void
}

interface ResourceState {
  generation: number
  lease?: CollaborationLease
}

const DEFAULT_TURN_TTL_MS = 10 * 60_000
const DEFAULT_TERMINAL_TTL_MS = 30_000
const DEFAULT_DISCONNECT_GRACE_MS = 30_000
const DEFAULT_MAX_ACTIVE_LEASES = 64

function cloneLease(lease: CollaborationLease): CollaborationLease {
  return { ...lease, holder: { ...lease.holder } }
}

/**
 * Host-owned collaboration write leases. A client can never supply its own
 * holder identity: the caller passes the authenticated connection context.
 * Generation is monotonic per resource and every mutation must present it.
 */
export class CollaborationLeaseRegistry {
  private readonly resources = new Map<string, ResourceState>()
  private readonly leases = new Map<string, CollaborationLease>()
  private readonly now: () => number
  private readonly createId: () => string
  private readonly defaultTurnTtlMs: number
  private readonly defaultTerminalTtlMs: number
  private readonly disconnectGraceMs: number
  private readonly maxActiveLeases: number
  private readonly onChange?: (event: CollaborationLeaseEvent) => void
  private readonly listeners = new Set<(event: CollaborationLeaseEvent) => void>()
  private revision = 0

  constructor(options: CollaborationLeaseRegistryOptions = {}) {
    this.now = options.now ?? Date.now
    this.createId = options.createId ?? randomUUID
    this.defaultTurnTtlMs = positive(options.defaultTurnTtlMs, DEFAULT_TURN_TTL_MS)
    this.defaultTerminalTtlMs = positive(options.defaultTerminalTtlMs, DEFAULT_TERMINAL_TTL_MS)
    this.disconnectGraceMs = nonNegative(options.disconnectGraceMs, DEFAULT_DISCONNECT_GRACE_MS)
    this.maxActiveLeases = positive(options.maxActiveLeases, DEFAULT_MAX_ACTIVE_LEASES)
    this.onChange = options.onChange
  }

  get activeLimit(): number {
    return this.maxActiveLeases
  }

  get currentRevision(): number {
    return this.revision
  }

  subscribe(listener: (event: CollaborationLeaseEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  acquire(input: AcquireCollaborationLeaseInput): CollaborationLease {
    const now = this.now()
    this.sweep(now)
    const key = resourceKey(input.resource, input.resourceId)
    const state = this.resources.get(key) ?? { generation: 0 }
    if (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 0) {
      throw new CollaborationLeaseError('INVALID_LEASE', 'The expected lease generation is invalid.')
    }
    if (input.expectedGeneration !== state.generation) {
      throw new CollaborationLeaseError(
        this.errorCode(input.resource, 'EXPIRED'),
        `Lease generation ${input.expectedGeneration} is stale; current generation is ${state.generation}.`,
      )
    }
    if (state.lease !== undefined && state.lease.state !== 'released' && state.lease.state !== 'expired') {
      throw new CollaborationLeaseError(
        this.errorCode(input.resource, 'OWNED'),
        `${input.resource} ${input.resourceId} is already leased.`,
      )
    }
    if (this.activeCount() >= this.maxActiveLeases) {
      throw new CollaborationLeaseError(this.errorCode(input.resource, 'REQUIRED'), 'The active lease limit has been reached.')
    }
    if (input.holder.connectionId.trim() === '' || input.holder.deviceId.trim() === '') {
      throw new CollaborationLeaseError('INVALID_LEASE', 'An authenticated connection and device are required.')
    }
    const ttlMs = positive(input.ttlMs, input.resource === 'session-turn' ? this.defaultTurnTtlMs : this.defaultTerminalTtlMs)
    const generation = state.generation + 1
    const lease: CollaborationLease = {
      leaseId: this.createId(),
      generation,
      resource: input.resource,
      resourceId: input.resourceId,
      holder: { ...input.holder },
      state: 'active',
      acquiredAt: now,
      expiresAt: now + ttlMs,
      renewable: input.renewable ?? input.resource === 'session-turn',
    }
    state.generation = generation
    state.lease = lease
    this.resources.set(key, state)
    this.leases.set(lease.leaseId, lease)
    this.emit({ type: 'lease.acquired', lease })
    return cloneLease(lease)
  }

  renew(leaseId: string, holder: CollaborationLeaseHolder, ttlMs?: number): CollaborationLease {
    const now = this.now()
    this.sweep(now)
    const lease = this.requireLease(leaseId)
    this.requireHolder(lease, holder)
    if (!lease.renewable) throw new CollaborationLeaseError('INVALID_LEASE', 'This lease is not renewable.')
    if (lease.state !== 'active') {
      throw new CollaborationLeaseError(
        this.errorCode(lease.resource, 'EXPIRED'),
        `Lease is ${lease.state} and cannot be renewed.`,
      )
    }
    const duration = positive(
      ttlMs,
      lease.resource === 'session-turn' ? this.defaultTurnTtlMs : this.defaultTerminalTtlMs,
    )
    lease.expiresAt = now + duration
    this.emit({ type: 'lease.renewed', lease })
    return cloneLease(lease)
  }

  release(leaseId: string, holder: CollaborationLeaseHolder): CollaborationLease {
    this.sweep(this.now())
    const lease = this.requireLease(leaseId)
    this.requireHolder(lease, holder)
    if (lease.state === 'released' || lease.state === 'expired') return cloneLease(lease)
    this.finish(lease, 'released')
    return cloneLease(lease)
  }

  async takeover(
    leaseId: string,
    generation: number,
    holder: CollaborationLeaseHolder,
    interrupt: () => Promise<void>,
  ): Promise<CollaborationLease> {
    this.sweep(this.now())
    const lease = this.requireLease(leaseId)
    if (lease.generation !== generation || lease.state !== 'active') {
      throw new CollaborationLeaseError(this.errorCode(lease.resource, 'EXPIRED'), 'Lease is no longer active.')
    }
    if (sameHolder(lease.holder, holder)) {
      throw new CollaborationLeaseError('INVALID_LEASE', 'The current holder already owns this lease.')
    }
    lease.state = 'interrupting'
    this.emit({ type: 'lease.takeover-pending', lease })
    try {
      await interrupt()
    } catch (error) {
      lease.state = 'active'
      this.emit({ type: 'lease.takeover-cancelled', lease })
      throw error
    }
    this.finish(lease, 'released')
    return this.acquire({
      resource: lease.resource,
      resourceId: lease.resourceId,
      holder,
      expectedGeneration: generation,
      ttlMs: lease.resource === 'session-turn' ? this.defaultTurnTtlMs : this.defaultTerminalTtlMs,
    })
  }

  /**
   * Called when an authenticated connection disappears. Active turn leases get
   * a short grace window so a reconnect does not hand a running turn to another
   * writer. Terminal leases are released immediately.
   */
  holderDisconnected(holder: CollaborationLeaseHolder, leaseId?: string): CollaborationLease[] {
    const now = this.now()
    this.sweep(now)
    const changed: CollaborationLease[] = []
    for (const lease of [...this.leases.values()]) {
      if (leaseId !== undefined && lease.leaseId !== leaseId) continue
      if (!sameHolder(lease.holder, holder) || lease.state !== 'active') continue
      if (lease.resource === 'terminal-input') {
        this.finish(lease, 'released')
      } else {
        lease.disconnectedAt = now
        lease.expiresAt = Math.min(lease.expiresAt, now + this.disconnectGraceMs)
        this.emit({ type: 'lease.holder-disconnected', lease })
      }
      changed.push(cloneLease(lease))
    }
    return changed
  }

  assertActive(leaseId: string, generation: number, holder?: CollaborationLeaseHolder): CollaborationLease {
    const now = this.now()
    this.sweep(now)
    const lease = this.requireLease(leaseId)
    if (lease.generation !== generation) {
      throw new CollaborationLeaseError(this.errorCode(lease.resource, 'EXPIRED'), 'Lease generation is stale.')
    }
    if (lease.state !== 'active' || !Number.isFinite(lease.expiresAt) || lease.expiresAt <= now) {
      throw new CollaborationLeaseError(this.errorCode(lease.resource, 'EXPIRED'), 'Lease is no longer active.')
    }
    if (holder !== undefined) this.requireHolder(lease, holder)
    return cloneLease(lease)
  }

  active(resource?: CollaborationLeaseResource, resourceId?: string): CollaborationLease[] {
    this.sweep(this.now())
    return [...this.leases.values()]
      .filter(lease => (resource === undefined || lease.resource === resource)
        && (resourceId === undefined || lease.resourceId === resourceId)
        && (lease.state === 'active' || lease.state === 'interrupting'))
      .map(cloneLease)
  }

  generation(resource: CollaborationLeaseResource, resourceId: string): number {
    this.sweep(this.now())
    return this.resources.get(resourceKey(resource, resourceId))?.generation ?? 0
  }

  resourceStates(): CollaborationResourceState[] {
    this.sweep(this.now())
    return [...this.resources.entries()].map(([key, state]) => {
      const separator = key.indexOf(':')
      return {
        resource: key.slice(0, separator) as CollaborationLeaseResource,
        resourceId: key.slice(separator + 1),
        generation: state.generation,
      }
    })
  }

  sweep(now = this.now()): void {
    for (const lease of [...this.leases.values()]) {
      if (lease.state !== 'active' && lease.state !== 'interrupting') continue
      // Keep expired entries available for generation fencing, but move them to
      // a terminal state and out of the active count.
      if (lease.expiresAt > now) continue
      this.finish(lease, 'expired')
    }
  }

  private requireLease(leaseId: string): CollaborationLease {
    const lease = this.leases.get(leaseId)
    if (lease === undefined) throw new CollaborationLeaseError('INVALID_LEASE', 'Lease not found.')
    return lease
  }

  private requireHolder(lease: CollaborationLease, holder: CollaborationLeaseHolder): void {
    if (!sameHolder(lease.holder, holder)) {
      throw new CollaborationLeaseError('INVALID_LEASE', 'Only the lease holder can mutate this lease.')
    }
  }

  private finish(lease: CollaborationLease, state: 'released' | 'expired'): void {
    if (lease.state === 'released' || lease.state === 'expired') return
    lease.state = state
    this.emit({ type: state === 'expired' ? 'lease.expired' : 'lease.released', lease })
  }

  private activeCount(): number {
    let count = 0
    for (const lease of this.leases.values()) {
      if (lease.state === 'active' || lease.state === 'interrupting') count++
    }
    return count
  }

  private errorCode(resource: CollaborationLeaseResource, suffix: 'REQUIRED' | 'OWNED' | 'EXPIRED'): CollaborationLeaseErrorCode {
    return resource === 'terminal-input'
      ? suffix === 'OWNED'
        ? 'TERMINAL_LEASE_REQUIRED'
        : suffix === 'EXPIRED'
          ? 'TERMINAL_LEASE_REQUIRED'
          : 'TERMINAL_LEASE_REQUIRED'
      : `SESSION_LEASE_${suffix}`
  }

  private emit(event: CollaborationLeaseEventData): void {
    const published = { ...event, revision: ++this.revision, lease: cloneLease(event.lease) } as CollaborationLeaseEvent
    this.onChange?.(published)
    for (const listener of [...this.listeners]) {
      try {
        listener(published)
      } catch {
        // A dead peer subscriber must not affect lease state for other peers.
      }
    }
  }
}

function resourceKey(resource: CollaborationLeaseResource, resourceId: string): string {
  return `${resource}:${resourceId}`
}

function sameHolder(a: CollaborationLeaseHolder, b: CollaborationLeaseHolder): boolean {
  return a.connectionId === b.connectionId && a.deviceId === b.deviceId && a.membershipId === b.membershipId
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function nonNegative(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : fallback
}
