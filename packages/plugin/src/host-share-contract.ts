import { z } from 'zod'

export const hostShareSchema = z.object({
  id: z.string().min(1),
  requestId: z.string().min(1).optional(),
  ownerUserId: z.string().min(1),
  hostDeviceId: z.string().min(1),
  guestUserId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  workspaceName: z.string().min(1).optional(),
  access: z.record(z.string(), z.unknown()),
  scopeDigest: z.string().min(1),
  accessVersion: z.number().int().positive(),
  status: z.enum(['active', 'revoked', 'expired']),
  expiresAt: z.number().int().positive().optional(),
  maxDevices: z.number().int().positive(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  revokedAt: z.number().int().positive().optional(),
}).strict()

export const hostShareListSchema = z.object({ items: z.array(hostShareSchema), nextCursor: z.null().optional() }).strict()

export type HostShareView = z.infer<typeof hostShareSchema>
export interface HostShareCreateInput {
  workspaceId: string
  workspaceName?: string
  guestUserId?: string
  access: Record<string, unknown>
  expiresAt?: number
  maxDevices?: number
}
export interface HostShareUpdateInput {
  workspaceId?: string
  workspaceName?: string
  access?: Record<string, unknown>
  expiresAt?: number | null
  maxDevices?: number
}
