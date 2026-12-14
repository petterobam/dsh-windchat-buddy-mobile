import type { ShareViewerPrincipal } from './share-viewer-principal.js'

type Resource = { readonly kind: 'global' } | { readonly kind: string; readonly id: string }
type Binding = {
  readonly role: { readonly name: string; readonly resource: string; readonly actions: readonly string[] }
  readonly resource: Resource
  readonly condition?: (request: { readonly action: string; readonly resource: Resource; readonly args?: Readonly<Record<string, unknown>> }) => { readonly kind: 'allow' } | { readonly kind: 'deny'; readonly reason: string }
}

export interface RemoteAccessControlLike {
  registerPolicy(kind: 'share-viewer', policy: {
    bindings(principal: ShareViewerPrincipal): readonly Binding[]
    explain?(request: { readonly action: string; readonly resource: Resource; readonly args?: Readonly<Record<string, unknown>> }): string | undefined
  }): () => void
  invalidate?(principal?: ShareViewerPrincipal): void
}

const READ_ACTIONS = [
  'session/list',
  'session/page',
  'session/projections',
  'session/observeEvent',
  'session/observeProjections',
  'session/observeState',
  'session/state',
  'session/events',
  'session/follow',
  'session/wait',
  'session/modelCatalog',
  'session/workspacePathApplications',
  'workspace/get',
  'workspace/list',
  'workspace/sessions',
] as const

const COLLABORATOR_ACTIONS = [
  'session/prompt',
  'session/updateQueue',
  'session/selectModel',
  'session/rename',
] as const

function includesWorkspace(value: unknown, workspaceId: string, depth = 0): boolean {
  if (depth > 5 || value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(item => includesWorkspace(item, workspaceId, depth + 1))
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'workspaceId' && item === workspaceId) return true
    if (typeof item === 'object' && includesWorkspace(item, workspaceId, depth + 1)) return true
  }
  return false
}

function shareWorkspaceBinding(principal: ShareViewerPrincipal, actions: readonly string[]): Binding {
  return {
    role: { name: 'share-workspace-read', resource: 'workspace', actions },
    resource: { kind: 'workspace', id: principal.workspaceId },
  }
}

/** Install the only policy allowed for cross-account peers. */
export function installShareViewerAccess(
  service: RemoteAccessControlLike | undefined,
  sessionsForWorkspace: (workspaceId: string) => readonly string[],
): () => void {
  if (service === undefined) return () => undefined
  return service.registerPolicy('share-viewer', {
    bindings(principal) {
      const actions = principal.access.prompt ? [...READ_ACTIONS, ...COLLABORATOR_ACTIONS] : [...READ_ACTIONS]
      return [
        {
          role: { name: 'share-session-list', resource: 'global', actions: ['session/list'] },
          resource: { kind: 'global' },
          condition: request => includesWorkspace(request.args, principal.workspaceId)
            ? { kind: 'allow' }
            : { kind: 'deny', reason: 'workspace-out-of-scope' },
        },
        shareWorkspaceBinding(principal, actions.filter(action => action.startsWith('workspace/'))),
        ...sessionsForWorkspace(principal.workspaceId).map(sessionId => ({
          role: { name: 'share-session', resource: 'session', actions },
          resource: { kind: 'session', id: sessionId },
        })),
      ]
    },
    explain(request) {
      return request.action.startsWith('approval/') || request.action.includes('terminal') || request.action.includes('plugin')
        ? 'owner-only'
        : 'no-allow'
    },
  })
}
