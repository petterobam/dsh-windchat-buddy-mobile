import { z } from 'zod'

export const collaborationLeaseResourceSchema = z.enum(['session-turn', 'terminal-input'])
export type CollaborationLeaseResource = z.infer<typeof collaborationLeaseResourceSchema>

export const collaborationLeaseHolderSchema = z.object({
  connectionId: z.string().min(1).max(128),
  deviceId: z.string().min(1).max(160),
  membershipId: z.string().min(1).max(160).optional(),
  displayName: z.string().min(1).max(160).optional(),
}).strict()
export type CollaborationLeaseHolder = z.infer<typeof collaborationLeaseHolderSchema>

export const collaborationLeaseSchema = z.object({
  leaseId: z.string().min(1).max(128),
  generation: z.number().int().positive().safe(),
  resource: collaborationLeaseResourceSchema,
  resourceId: z.string().min(1).max(256),
  holder: collaborationLeaseHolderSchema,
  state: z.enum(['active', 'interrupting']),
  acquiredAt: z.number().int().nonnegative().safe(),
  expiresAt: z.number().int().nonnegative().safe(),
  renewable: z.boolean(),
  disconnectedAt: z.number().int().nonnegative().safe().optional(),
}).strict()
export type CollaborationLeaseView = z.infer<typeof collaborationLeaseSchema>

export const collaborationLeaseAcquireRequestSchema = z.object({
  resource: collaborationLeaseResourceSchema,
  resourceId: z.string().min(1).max(256),
  expectedGeneration: z.number().int().nonnegative().safe(),
  ttlMs: z.number().int().positive().safe().optional(),
  renewable: z.boolean().optional(),
}).strict()
export type CollaborationLeaseAcquireRequest = z.infer<typeof collaborationLeaseAcquireRequestSchema>

export const collaborationLeaseRenewRequestSchema = z.object({
  leaseId: z.string().min(1).max(128),
  generation: z.number().int().positive().safe(),
  ttlMs: z.number().int().positive().safe().optional(),
}).strict()
export type CollaborationLeaseRenewRequest = z.infer<typeof collaborationLeaseRenewRequestSchema>

export const collaborationLeaseReleaseRequestSchema = z.object({
  leaseId: z.string().min(1).max(128),
  generation: z.number().int().positive().safe(),
}).strict()
export type CollaborationLeaseReleaseRequest = z.infer<typeof collaborationLeaseReleaseRequestSchema>

export const collaborationLeaseTakeoverRequestSchema = collaborationLeaseReleaseRequestSchema
export type CollaborationLeaseTakeoverRequest = CollaborationLeaseReleaseRequest

export const collaborationLeaseReleaseResultSchema = z.object({
  leaseId: z.string().min(1).max(128),
  generation: z.number().int().positive().safe(),
  released: z.literal(true),
}).strict()
export type CollaborationLeaseReleaseResult = z.infer<typeof collaborationLeaseReleaseResultSchema>

export const collaborationResourceStateSchema = z.object({
  resource: collaborationLeaseResourceSchema,
  resourceId: z.string().min(1).max(256),
  generation: z.number().int().nonnegative().safe(),
}).strict()
export type CollaborationResourceState = z.infer<typeof collaborationResourceStateSchema>

export const collaborationDescribeResultSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative().safe(),
  self: collaborationLeaseHolderSchema,
  peers: z.array(collaborationLeaseHolderSchema),
  limits: z.object({
    maxWritersPerSession: z.literal(1),
    maxActiveLeases: z.number().int().positive().safe(),
  }).strict(),
  leases: z.array(collaborationLeaseSchema),
  resources: z.array(collaborationResourceStateSchema),
}).strict()
export type CollaborationDescribeResult = z.infer<typeof collaborationDescribeResultSchema>

export const collaborationLeaseEventSchema = collaborationLeaseSchema.extend({
  state: z.enum(['active', 'interrupting', 'expired', 'released']),
}).strict()

export const collaborationEventSchema = z.object({
  revision: z.number().int().positive().safe(),
  type: z.enum(['lease.acquired', 'lease.renewed', 'lease.released', 'lease.expired', 'lease.holder-disconnected', 'lease.takeover-pending', 'lease.takeover-cancelled']),
  lease: collaborationLeaseEventSchema,
}).strict()
export type CollaborationEvent = z.infer<typeof collaborationEventSchema>

export const collaborationFollowResultSchema = collaborationDescribeResultSchema.extend({
  streamId: z.string().min(1).max(128),
}).strict()
export type CollaborationFollowResult = z.infer<typeof collaborationFollowResultSchema>

export const collaborationInteractionKindSchema = z.enum(['approval', 'question'])
export type CollaborationInteractionKind = z.infer<typeof collaborationInteractionKindSchema>

/** A guest-safe waiting indicator. It deliberately carries no Host payload. */
export const collaborationInteractionSummarySchema = z.object({
  sessionId: z.string().min(1).max(256),
  kind: collaborationInteractionKindSchema,
  updatedAt: z.number().int().nonnegative().safe(),
}).strict()
export type CollaborationInteractionSummary = z.infer<typeof collaborationInteractionSummarySchema>

export const collaborationInteractionsResultSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative().safe(),
  interactions: z.array(collaborationInteractionSummarySchema).max(64),
}).strict()
export type CollaborationInteractionsResult = z.infer<typeof collaborationInteractionsResultSchema>
