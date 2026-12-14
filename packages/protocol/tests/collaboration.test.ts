import { describe, expect, it } from 'vitest'
import {
  collaborationDescribeResultSchema,
  collaborationInteractionsResultSchema,
  collaborationLeaseAcquireRequestSchema,
  collaborationLeaseReleaseRequestSchema,
  collaborationLeaseRenewRequestSchema,
} from '../src/index.js'

describe('collaboration protocol', () => {
  it('accepts bounded lease acquisition and rejects caller-supplied holders', () => {
    expect(collaborationLeaseAcquireRequestSchema.parse({
      resource: 'session-turn', resourceId: 'session-1', expectedGeneration: 0, ttlMs: 60_000,
    })).toMatchObject({ expectedGeneration: 0 })
    expect(() => collaborationLeaseAcquireRequestSchema.parse({
      resource: 'session-turn', resourceId: 'session-1', expectedGeneration: 0,
      holder: { connectionId: 'forged', deviceId: 'forged' },
    })).toThrow()
    expect(() => collaborationLeaseAcquireRequestSchema.parse({
      resource: 'session-turn', resourceId: 'session-1', expectedGeneration: -1,
    })).toThrow()
  })

  it('validates bounded guest interaction summaries without host payloads', () => {
    expect(collaborationInteractionsResultSchema.parse({
      version: 1,
      revision: 7,
      interactions: [{ sessionId: 'session-1', kind: 'approval', updatedAt: 100 }],
    })).toMatchObject({ interactions: [{ kind: 'approval' }] })
    expect(() => collaborationInteractionsResultSchema.parse({
      version: 1,
      revision: 7,
      interactions: [{ sessionId: 'session-1', kind: 'approval', updatedAt: 100, command: 'rm -rf' }],
    })).toThrow()
  })

  it('validates versioned renew, release and describe envelopes', () => {
    expect(collaborationLeaseRenewRequestSchema.parse({ leaseId: 'lease-1', generation: 2, ttlMs: 30_000 }))
      .toEqual({ leaseId: 'lease-1', generation: 2, ttlMs: 30_000 })
    expect(collaborationLeaseReleaseRequestSchema.parse({ leaseId: 'lease-1', generation: 2 }))
      .toEqual({ leaseId: 'lease-1', generation: 2 })
    expect(collaborationDescribeResultSchema.parse({
      version: 1,
      revision: 1,
      self: { connectionId: 'connection-1', deviceId: 'phone-1' },
      peers: [{ connectionId: 'connection-1', deviceId: 'phone-1' }],
      limits: { maxWritersPerSession: 1, maxActiveLeases: 64 },
      leases: [{
        leaseId: 'lease-1',
        generation: 1,
        resource: 'session-turn',
        resourceId: 'session-1',
        holder: { connectionId: 'connection-1', deviceId: 'phone-1' },
        state: 'active',
        acquiredAt: 100,
        expiresAt: 200,
        renewable: true,
      }],
      resources: [{ resource: 'session-turn', resourceId: 'session-1', generation: 1 }],
    })).toMatchObject({ version: 1, leases: [{ generation: 1 }] })
  })
})
