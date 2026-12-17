import type { ClientReact } from './types.js'
import type { Translate } from '../client-locale.js'
import type { HostShareView } from '../host-share-contract.js'
import { messageOf } from './presentation.js'
import { createHostPairingPanel } from './pairing.js'

function uniqueShares(shares: readonly HostShareView[]): HostShareView[] {
  const seen = new Set<string>()
  return shares.filter(share => {
    if (seen.has(share.id)) return false
    seen.add(share.id)
    return true
  })
}

function newShareRequestId(): string {
  const randomUUID = globalThis.crypto?.randomUUID
  return typeof randomUUID === 'function' ? randomUUID.call(globalThis.crypto) : `share-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export function createHostSharePanel(React: ClientReact) {
  const HostPairingPanel = createHostPairingPanel(React)
  return function HostSharePanel(props: {
    control: <T>(endpoint: string, payload?: unknown) => Promise<T>
    serverUrl: string
    disabled: boolean
    t: Translate
  }): unknown {
    const { t } = props
    const [shares, setShares] = React.useState<HostShareView[]>([])
    const [workspaces, setWorkspaces] = React.useState<Array<{ workspaceId: string; path: string; title: string }>>([])
    const [workspaceId, setWorkspaceId] = React.useState('')
    const [workspaceName, setWorkspaceName] = React.useState('')
    const [mode, setMode] = React.useState<'viewer' | 'collaborator' | 'editor'>('viewer')
    const [days, setDays] = React.useState(1)
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState<string | undefined>(undefined)
    const [notice, setNotice] = React.useState<string | undefined>(undefined)
    const [invite, setInvite] = React.useState<HostShareView | undefined>(undefined)
    const mounted = React.useRef(false)
    const flight = React.useRef(false)

    React.useEffect(() => {
      mounted.current = true
      return () => { mounted.current = false }
    }, [])

    const readShares = async (): Promise<void> => {
      const next = await props.control<HostShareView[]>('host.shares.list')
      if (mounted.current) setShares(uniqueShares(next))
    }

    const refresh = async (): Promise<void> => {
      if (flight.current) return
      flight.current = true
      try {
        await readShares()
      } catch (reason) {
        if (mounted.current) setError(messageOf(reason, t))
      } finally {
        flight.current = false
      }
    }

    const refreshWorkspaces = async (): Promise<void> => {
      try {
        const next = await props.control<Array<{ workspaceId: string; path: string; title: string }>>('host.workspaces.list')
        if (!mounted.current) return
        setWorkspaces(next)
        if (workspaceId === '' && next[0] !== undefined) {
          setWorkspaceId(next[0].workspaceId)
          if (workspaceName.trim() === '') setWorkspaceName(next[0].title)
        }
      } catch (reason) {
        if (mounted.current) setError(messageOf(reason, t))
      }
    }

    React.useEffect(() => {
      if (props.disabled || !props.serverUrl) return
      void refresh()
      void refreshWorkspaces()
    }, [props.serverUrl, props.disabled])

    const run = async (action: 'create' | 'revoke', shareId?: string): Promise<void> => {
      if (flight.current) return
      flight.current = true
      setBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        if (action === 'create') {
          const expiresAt = Date.now() + Math.max(1, Math.min(30, days)) * 86_400_000
          const result = await props.control<HostShareView[]>('host.shares.create', {
            requestId: newShareRequestId(),
            workspaceId: workspaceId.trim(),
            ...(workspaceName.trim() === '' ? {} : { workspaceName: workspaceName.trim() }),
            access: { observe: true, prompt: mode !== 'viewer', editFiles: mode === 'editor' },
            expiresAt,
            maxDevices: 1,
          })
          if (mounted.current) {
            setShares(previous => uniqueShares([...result, ...previous]))
            setInvite(result[0])
            setNotice(t('hostSharesCreated'))
            setWorkspaceId('')
            setWorkspaceName('')
            await readShares()
          }
        } else if (shareId !== undefined) {
          const result = await props.control<HostShareView[]>('host.shares.revoke', { shareId })
          if (mounted.current) {
            setShares(previous => previous.map(item => result.find(changed => changed.id === item.id) ?? item))
            if (invite?.id === shareId) setInvite(undefined)
            setNotice(t('hostSharesRevoked'))
            await readShares()
          }
        }
      } catch (reason) {
        if (mounted.current) setError(messageOf(reason, t))
      } finally {
        flight.current = false
        if (mounted.current) setBusy(false)
      }
    }

    const status = (share: HostShareView): string => share.status === 'active'
      ? share.guestUserId === undefined ? t('pairingHint') : t('pairingPending')
      : t('pairingClosed')

    return React.createElement('section', { className: 'dshRemoteHostShares', 'aria-label': t('hostSharesTitle') },
      React.createElement('div', { className: 'dshRemoteHostSharesHeader' },
        React.createElement('strong', null, t('hostSharesTitle')),
        React.createElement('p', null, t('hostSharesHint'))),
      React.createElement('div', { className: 'dshRemoteHostSharesForm' },
        React.createElement('label', null, t('hostSharesWorkspace'), React.createElement('select', {
          value: workspaceId, disabled: busy || props.disabled,
          onChange: (event: Event) => {
            const next = (event.target as HTMLSelectElement).value
            setWorkspaceId(next)
            const workspace = workspaces.find(item => item.workspaceId === next)
            if (workspace !== undefined) setWorkspaceName(workspace.title)
          },
        }, ...workspaces.map(workspace => React.createElement('option', {
          key: workspace.workspaceId, value: workspace.workspaceId,
        }, workspace.title === '' ? workspace.path : workspace.title)))),
        React.createElement('label', null, t('hostSharesWorkspaceName'), React.createElement('input', {
          type: 'text', value: workspaceName, disabled: busy || props.disabled,
          onChange: (event: Event) => setWorkspaceName((event.target as HTMLInputElement).value),
        })),
        React.createElement('label', null, t('hostSharesMode'), React.createElement('select', {
          value: mode, disabled: busy || props.disabled,
          onChange: (event: Event) => setMode((event.target as HTMLSelectElement).value as 'viewer' | 'collaborator' | 'editor'),
        }, React.createElement('option', { value: 'viewer' }, t('hostSharesViewer')),
        React.createElement('option', { value: 'collaborator' }, t('hostSharesCollaborator')),
        React.createElement('option', { value: 'editor' }, t('hostSharesEditor')))),
        React.createElement('label', null, t('hostSharesExpiryDays'), React.createElement('input', {
          type: 'number', min: 1, max: 30, value: days, disabled: busy || props.disabled,
          onChange: (event: Event) => setDays(Number((event.target as HTMLInputElement).value) || 1),
        })),
        React.createElement('button', {
          type: 'button', className: 'dshRemoteSave', disabled: busy || props.disabled || workspaceId.trim() === '',
          onClick: () => void run('create'),
        }, t('hostSharesCreate'))),
      invite === undefined ? null : React.createElement('section', { className: 'dshRemoteHostShareInvite' },
        React.createElement(HostPairingPanel, {
          key: invite.id,
          control: props.control,
          serverUrl: props.serverUrl,
          disabled: props.disabled,
          t,
          shareId: invite.id,
          autoStart: true,
          onComplete: async () => { await refresh() },
          onDismiss: async () => { setInvite(undefined); await refresh() },
        })),
      mode === 'collaborator' ? React.createElement('p', { className: 'dshRemoteSettingsState', role: 'status' }, t('hostSharesCollaboratorHint')) : null,
      mode === 'editor' ? React.createElement('p', { className: 'dshRemoteSettingsState', role: 'status' }, t('hostSharesEditorHint')) : null,
      shares.length === 0 ? React.createElement('p', { className: 'dshRemoteSettingsState' }, t('hostSharesEmpty')) : null,
      ...shares.map(share => React.createElement('div', { key: share.id, className: 'dshRemoteHostShareRow' },
        React.createElement('div', null,
          React.createElement('strong', null, share.workspaceName ?? share.workspaceId ?? share.id),
          React.createElement('p', null, status(share)),
          share.expiresAt === undefined ? null : React.createElement('p', null, t('pairingExpires', {
            time: new Date(share.expiresAt).toLocaleString(),
          }))),
        share.status === 'active' ? React.createElement('div', { className: 'dshRemoteHostShareActions' },
          React.createElement('button', {
            type: 'button', className: 'dshRemoteManagedSecondary', disabled: busy || props.disabled,
            onClick: () => setInvite(share),
          }, t('pairingStart')),
          React.createElement('button', {
            type: 'button', className: 'dshRemoteDiscard', disabled: busy || props.disabled,
            onClick: () => void run('revoke', share.id),
          }, t('hostSharesRevoke'))) : null)),
      notice === undefined ? null : React.createElement('p', { className: 'dshRemoteNotice', role: 'status' }, notice),
      error === undefined ? null : React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error))
  }
}
