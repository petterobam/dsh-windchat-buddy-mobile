import { z } from 'zod';
import { deviceTokenPairSchema } from '@dsh-remote/protocol';
export const pairingModeSchema = z.enum(['owner_bind', 'host_share']);
export const pairingDeviceSchema = z.object({
    deviceId: z.string().min(1).max(128), name: z.string().max(128), role: z.enum(['host', 'client']),
    platform: z.string().max(64), identityKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    clientVersion: z.string().max(64).nullable().optional(), harnessVersion: z.string().max(64).nullable().optional(),
    nameVersion: z.number().int().positive().safe().optional(),
    productId: z.string().min(1).max(128).optional(), appId: z.string().min(1).max(256).optional(),
    appVariant: z.enum(['stable', 'beta', 'dev']).optional(), channel: z.string().min(1).max(64).optional(),
    installationId: z.string().min(8).max(128).optional(), deviceModel: z.string().min(1).max(160).optional(),
    osVersion: z.string().min(1).max(160).optional(), buildNumber: z.string().min(1).max(64).optional(),
}).strict();
export type PairingDevice = z.infer<typeof pairingDeviceSchema>;
export const pairingCreatedSchema = z.object({ v: z.literal(1), sessionId: z.string().uuid(), expiresAt: z.number().int().positive(),
    serverPublicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/), scanSecret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    serverUrl: z.string().url().optional(), host: pairingDeviceSchema, mode: pairingModeSchema.optional(),
    shareId: z.string().min(1).max(64).optional(), accessVersion: z.number().int().positive().optional() }).strict();
export const pairingCredentialsSchema = z.object({ account: z.string().min(1).max(254), accountKind: z.enum(['standard', 'device_only']),
    device: pairingDeviceSchema, inboundOnly: z.boolean(), pairingRestricted: z.boolean(), tokens: deviceTokenPairSchema }).strict();
export const pairingStatusSchema = z.object({ v: z.literal(1), sessionId: z.string().uuid(),
    state: z.enum(['created', 'claimed', 'approved', 'completed', 'failed', 'cancelled', 'expired']),
    expiresAt: z.number().int().positive(), recoverUntil: z.number().int().positive(), failureReason: z.string().nullable(),
    attemptConsumed: z.boolean(), submissionId: z.string().nullable(), host: pairingDeviceSchema,
    mobile: pairingDeviceSchema.nullable(), credentials: pairingCredentialsSchema.nullable(), mode: pairingModeSchema.optional(),
    shareId: z.string().min(1).max(64).optional(), accessVersion: z.number().int().positive().optional() }).strict();
export type PairingCredentials = z.infer<typeof pairingCredentialsSchema>;
export type PairingMode = z.infer<typeof pairingModeSchema>;
/** Snapshot captured before the paired Host submission or status request. */
export interface PairingAuthorization {
    generation: string | undefined;
    sessionId: string;
}
export interface HostPairingView {
    sessionId: string;
    state: z.infer<typeof pairingStatusSchema>['state'];
    expiresAt: number;
    serverUrl: string;
    hostFingerprint: string;
    qrPayload?: string;
    mobile?: {
        deviceId: string;
        name: string;
        fingerprint: string;
    };
    failureReason?: string;
    mode?: PairingMode;
    shareId?: string;
    accessVersion?: number;
    canRetry: boolean;
    localSaved: boolean;
}
export const savedPairingSchema = z.object({ serverUrl: z.string().url(), deviceId: z.string(), session: pairingCreatedSchema, qrFormat: z.literal('fragment-ticket-v1').optional(),
    state: pairingStatusSchema.shape.state, mobile: pairingDeviceSchema.optional(), submission: z.string().optional(), localSaved: z.boolean() }).strict();
