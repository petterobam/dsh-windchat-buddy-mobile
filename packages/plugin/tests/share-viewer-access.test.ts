import { expect, it, vi } from 'vitest'
import { installShareViewerAccess, type RemoteAccessControlLike } from '../src/share-viewer-access.js'
import type { ShareViewerPrincipal } from '../src/share-viewer-principal.js'

const principal: ShareViewerPrincipal = {
  kind: 'share-viewer',
  shareId: 'share-01',
  actorUserId: 'guest-user',
  deviceId: 'guest-device',
  accessVersion: 2,
  workspaceId: 'workspace-01',
  access: { observe: true, prompt: false, stopOwnTurn: false, editFiles: false, viewTerminal: false },
}

it('binds only the shared workspace and cached sessions for a viewer', () => {
  let policy: Parameters<RemoteAccessControlLike['registerPolicy']>[1] | undefined
  const invalidate = vi.fn()
  const dispose = installShareViewerAccess({
    registerPolicy: (_kind, value) => { policy = value; return () => undefined },
    invalidate,
  }, workspaceId => workspaceId === principal.workspaceId ? ['session-01'] : ['session-outside'])
  expect(policy).toBeDefined()
  const bindings = policy!.bindings(principal)
  expect(bindings.some(binding => binding.resource.kind === 'workspace' && binding.resource.id === principal.workspaceId)).toBe(true)
  expect(bindings.some(binding => binding.resource.kind === 'session' && binding.resource.id === 'session-01')).toBe(true)
  const global = bindings.find(binding => binding.resource.kind === 'global')!
  expect(global.condition?.({ action: 'session/list', resource: { kind: 'global' }, args: { workspaceId: principal.workspaceId } })).toEqual({ kind: 'allow' })
  expect(global.condition?.({ action: 'session/list', resource: { kind: 'global' }, args: { workspaceId: 'outside' } })).toMatchObject({ kind: 'deny' })
  const session = bindings.find(binding => binding.resource.kind === 'session')!
  expect(session.role.actions).not.toContain('session/prompt')
  expect(policy!.explain?.({ action: 'terminal/create', resource: { kind: 'workspace', id: principal.workspaceId } })).toBe('owner-only')
  dispose()
})

it('adds prompt actions only for a collaborator principal', () => {
  let policy: Parameters<RemoteAccessControlLike['registerPolicy']>[1] | undefined
  installShareViewerAccess({ registerPolicy: (_kind, value) => { policy = value; return () => undefined } }, () => ['session-01'])
  const collaborator = { ...principal, access: { ...principal.access, prompt: true } }
  const session = policy!.bindings(collaborator).find(binding => binding.resource.kind === 'session')!
  expect(session.role.actions).toContain('session/prompt')
  expect(session.role.actions).toContain('session/updateQueue')
})
