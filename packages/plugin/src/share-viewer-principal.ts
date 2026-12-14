import type { PeerConnectionContext } from './connection-controller.js'

export interface ShareViewerAccess {
  readonly observe: boolean
  readonly prompt: boolean
  readonly stopOwnTurn: boolean
  readonly editFiles: boolean
  readonly viewTerminal: boolean
}

export interface ShareViewerPrincipal {
  readonly [key: string]: unknown
  readonly kind: 'share-viewer'
  readonly shareId: string
  readonly actorUserId: string
  readonly deviceId: string
  readonly accessVersion: number
  readonly workspaceId: string
  readonly workspaceName?: string
  readonly access: ShareViewerAccess
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'share-viewer': ShareViewerPrincipal
  }
}

/** Build the only principal a cross-account Host Share may speak as. */
export function shareViewerPrincipal(context: PeerConnectionContext): ShareViewerPrincipal {
  if (context.authorization !== 'host_share'
    || context.shareId === undefined
    || context.workspaceId === undefined
    || context.accessVersion === undefined) {
    throw new Error('Host Share connection context is incomplete.')
  }
  const access = context.access ?? {}
  return {
    kind: 'share-viewer',
    shareId: context.shareId,
    actorUserId: context.actorUserId ?? context.peerDeviceId,
    deviceId: context.peerDeviceId,
    accessVersion: context.accessVersion,
    workspaceId: context.workspaceId,
    ...(context.workspaceName === undefined ? {} : { workspaceName: context.workspaceName }),
    access: {
      observe: access.observe === true,
      prompt: access.prompt === true,
      stopOwnTurn: access.stopOwnTurn === true,
      editFiles: access.editFiles === true,
      viewTerminal: access.viewTerminal === true,
    },
  }
}
