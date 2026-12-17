import type { Translate } from '../client-locale.js'
import { formatLocalTime, messageOf } from './presentation.js'
import type { ClientReact, ManagedDevice } from './types.js'

export function createManagedDevicesPanel(React: ClientReact) {
  return function ManagedDevicesPanel(props: {
    control: <T>(endpoint: string, payload?: unknown) => Promise<T>
    disabled: boolean
    deviceRevision?: number
    refreshRevision?: number
    highlightDeviceId?: string
    onAddDevice?: () => void
    t: Translate
  }): unknown {
    const { t } = props
    const [devices, setDevices] = React.useState<ManagedDevice[]>([])
    const [loading, setLoading] = React.useState(false)
    const [error, setError] = React.useState<string | undefined>(undefined)
    const [notice, setNotice] = React.useState<string | undefined>(undefined)
    const [editingId, setEditingId] = React.useState<string | undefined>(undefined)
    const [draftName, setDraftName] = React.useState('')
    const [savingId, setSavingId] = React.useState<string | undefined>(undefined)
    const [actionId, setActionId] = React.useState<string | undefined>(undefined)
    const mounted = React.useRef(true)
    const requestRun = React.useRef(0)
    const revokedIds = React.useRef(new Set<string>())

    React.useEffect(() => () => { mounted.current = false }, [])

    const load = React.useCallback(async () => {
      if (props.disabled) return
      const run = ++requestRun.current
      setLoading(true)
      setError(undefined)
      try {
        const items = await props.control<ManagedDevice[]>('host.devices.list')
        if (!mounted.current || run !== requestRun.current) return
        setDevices(items)
      } catch (reason) {
        if (!mounted.current || run !== requestRun.current) return
        setError(messageOf(reason, t) || t('managedDevicesFailed'))
      } finally {
        if (mounted.current && run === requestRun.current) setLoading(false)
      }
    }, [props.disabled])

    React.useEffect(() => { void load() }, [load])
    React.useEffect(() => {
      if ((props.deviceRevision ?? 0) > 0 || (props.refreshRevision ?? 0) > 0) void load()
    }, [props.deviceRevision, props.refreshRevision])
    const beginRename = (device: ManagedDevice): void => {
      setEditingId(device.deviceId)
      setDraftName(device.name)
      setError(undefined)
      setNotice(undefined)
    }

    const cancelRename = (): void => {
      setEditingId(undefined)
      setDraftName('')
    }

    const saveRename = async (device: ManagedDevice): Promise<void> => {
      const name = draftName.trim()
      if (name === '' || savingId !== undefined) return
      setSavingId(device.deviceId)
      setError(undefined)
      setNotice(undefined)
      try {
        const updated = await props.control<ManagedDevice>('host.device.rename', {
          deviceId: device.deviceId,
          name,
          ...(device.nameVersion === undefined ? {} : { expectedNameVersion: device.nameVersion }),
        })
        if (!mounted.current) return
        setDevices(current => current.map(item => item.deviceId === updated.deviceId ? { ...device, ...updated } : item))
        setEditingId(undefined)
        setDraftName('')
        setNotice(t('managedDeviceRenamed'))
      } catch (reason) {
        if (!mounted.current) return
        const code = typeof reason === 'object' && reason !== null && 'code' in reason
          ? String((reason as { code?: unknown }).code ?? '')
          : ''
        setError(code === 'NAME_VERSION_CONFLICT' ? t('managedDeviceRenameConflict') : messageOf(reason, t))
        if (code === 'NAME_VERSION_CONFLICT') await load()
      } finally {
        if (mounted.current) setSavingId(undefined)
      }
    }

    const runAction = async (key: string, confirmed: boolean, action: () => Promise<void>): Promise<void> => {
      if (!confirmed || actionId !== undefined) return
      setActionId(key)
      setError(undefined)
      setNotice(undefined)
      try {
        await action()
      } catch (reason) {
        if (!mounted.current) return
        setError(messageOf(reason, t))
      } finally {
        if (mounted.current) setActionId(undefined)
      }
    }

    const disconnect = (device: ManagedDevice): Promise<void> => runAction(
      `${device.deviceId}:disconnect`,
      window.confirm(t('managedDeviceDisconnectConfirm')),
      async () => {
        const result = await props.control<{ disconnected: number }>('host.device.disconnect', { deviceId: device.deviceId })
        if (!mounted.current) return
        setNotice(result.disconnected > 0 ? t('managedDeviceDisconnected') : t('managedDeviceAlreadyOffline'))
        await load()
      },
    )

    const suspend = (device: ManagedDevice): Promise<void> => runAction(
      `${device.deviceId}:suspend`,
      window.confirm(t('managedDeviceSuspendConfirm')),
      async () => {
        await props.control('host.device.suspend', { deviceId: device.deviceId })
        if (!mounted.current) return
        setNotice(t('managedDeviceSuspended'))
        await load()
      },
    )

    const resume = (device: ManagedDevice): Promise<void> => runAction(
      `${device.deviceId}:resume`,
      true,
      async () => {
        await props.control('host.device.resume', { deviceId: device.deviceId })
        if (!mounted.current) return
        setNotice(t('managedDeviceResumed'))
        await load()
      },
    )

    const forget = (device: ManagedDevice): Promise<void> => runAction(
      `${device.deviceId}:forget`,
      window.confirm(t('revokeDeviceConfirm')),
      async () => {
        await props.control('host.device.forget', { deviceId: device.deviceId, membershipId: device.membershipId })
        if (!mounted.current) return
        revokedIds.current.add(device.deviceId)
        setDevices(current => current.filter(item => item.deviceId !== device.deviceId))
        setNotice(t('deviceRevoked'))
      },
    )

    const variantLabel = (device: ManagedDevice): string => device.appVariant === 'stable'
      ? t('managedDeviceVariantStable')
      : device.appVariant === 'beta'
        ? t('managedDeviceVariantBeta')
        : device.appVariant === 'dev'
          ? t('managedDeviceVariantDev')
          : t('managedDeviceVariantLegacy')
    const meta = (device: ManagedDevice): string => [
      device.osVersion,
      device.deviceModel,
      device.clientVersion === undefined ? undefined : `v${device.clientVersion}`,
      device.appId,
    ].filter(Boolean).join(' · ')
    const detail = (device: ManagedDevice): string => [
      device.productId,
      device.installationId === undefined ? undefined : `installation ${device.installationId}`,
      device.buildNumber === undefined ? undefined : `build ${device.buildNumber}`,
      device.lastSeenAt === undefined ? undefined : t('lastActive', { time: formatLocalTime(device.lastSeenAt) }),
      device.locallyTrusted ? t('managedDeviceLocalTrusted') : undefined,
      device.localPolicy?.state === 'suspended' ? t('managedDeviceSuspendedState') : undefined,
      device.localPolicy?.state === 'revoked' ? t('managedDeviceRevokedState') : undefined,
    ].filter(Boolean).join(' · ')

    const deviceRows = devices.map(device => {
      const highlighted = props.highlightDeviceId === device.deviceId
      const wasRevoked = revokedIds.current.has(device.deviceId)
      const editing = editingId === device.deviceId
      const stateLabel = device.localPolicy?.state === 'suspended'
        ? t('managedDeviceSuspendedState')
        : device.localPolicy?.state === 'revoked'
          ? t('managedDeviceRevokedState')
          : device.online === true ? t('managedDeviceOnline') : t('managedDeviceOffline')
      const actions = editing
        ? React.createElement(React.Fragment, null,
          React.createElement('button', {
            type: 'button', className: 'dshRemoteManagedPrimary',
            disabled: savingId === device.deviceId || draftName.trim() === '',
            onClick: () => void saveRename(device),
          }, savingId === device.deviceId ? t('saving') : t('managedDeviceSave')),
          React.createElement('button', {
            type: 'button', className: 'dshRemoteManagedSecondary',
            disabled: savingId === device.deviceId,
            onClick: cancelRename,
          }, t('cancelServiceAddressEdit')))
        : React.createElement(React.Fragment, null,
          React.createElement('button', {
            type: 'button', className: 'dshRemoteManagedSecondary',
            disabled: props.disabled || actionId !== undefined,
            onClick: () => beginRename(device),
          }, t('managedDeviceRename')),
          device.localPolicy?.state === 'suspended'
            ? React.createElement('button', {
              type: 'button', className: 'dshRemoteManagedSecondary',
              disabled: props.disabled || actionId !== undefined,
              onClick: () => void resume(device),
            }, actionId === `${device.deviceId}:resume` ? t('saving') : t('managedDeviceResume'))
            : React.createElement(React.Fragment, null,
              React.createElement('button', {
                type: 'button', className: 'dshRemoteManagedSecondary',
                disabled: props.disabled || actionId !== undefined || device.online !== true,
                onClick: () => void disconnect(device),
              }, actionId === `${device.deviceId}:disconnect` ? t('saving') : t('managedDeviceDisconnect')),
              React.createElement('button', {
                type: 'button', className: 'dshRemoteManagedSecondary',
                disabled: props.disabled || actionId !== undefined,
                onClick: () => void suspend(device),
              }, actionId === `${device.deviceId}:suspend` ? t('saving') : t('managedDeviceSuspend'))),
          React.createElement('button', {
            type: 'button', className: 'dshRemoteManagedDanger',
            disabled: props.disabled || actionId !== undefined,
            onClick: () => void forget(device),
          }, actionId === `${device.deviceId}:forget` ? t('revokingDevice') : t('revokeDevice')))

      return React.createElement('article', {
        key: device.deviceId,
        className: `dshRemoteManagedDevice${highlighted ? ' isHighlighted' : ''}`,
      },
        React.createElement('div', { className: 'dshRemoteManagedDeviceMain' },
          React.createElement('div', { className: 'dshRemoteManagedDeviceTitle' },
            React.createElement('span', {
              className: `dshRemoteManagedDeviceDot${device.online === true ? ' isOnline' : ''}`,
              'aria-hidden': true,
            }),
            editing
              ? React.createElement('input', {
                type: 'text',
                maxLength: 80,
                value: draftName,
                disabled: savingId === device.deviceId,
                'aria-label': t('managedDeviceRename'),
                autoFocus: true,
                onChange: (event: Event) => setDraftName((event.target as HTMLInputElement).value),
                onKeyDown: (event: KeyboardEvent) => {
                  if (event.key === 'Enter') { event.preventDefault(); void saveRename(device) }
                  else if (event.key === 'Escape') { event.preventDefault(); cancelRename() }
                },
              })
              : React.createElement('strong', null, device.name),
            React.createElement('span', { className: 'dshRemoteManagedVariant' }, variantLabel(device)),
            React.createElement('span', {
              className: `dshRemoteManagedState${device.online === true && device.localPolicy?.state === undefined ? ' isOnline' : ''}`,
            }, stateLabel),
            highlighted ? React.createElement('span', { className: 'dshRemoteManagedBadge' },
              t(wasRevoked ? 'managedDeviceReauthorized' : 'managedDeviceNewlyAdded')) : null),
          React.createElement('p', null, meta(device)),
          React.createElement('small', { title: device.appId ?? device.productId ?? '' }, detail(device))),
        React.createElement('div', { className: 'dshRemoteManagedDeviceActions' }, actions))
    })

    return React.createElement('section', {
      className: 'dshRemoteManagedDevices',
      'aria-labelledby': 'dsh-remote-managed-devices-title',
    },
      React.createElement('div', { className: 'dshRemoteManagedDevicesHeader' },
        React.createElement('div', null,
          React.createElement('strong', { id: 'dsh-remote-managed-devices-title' }, t('deviceAccessTitle')),
          React.createElement('p', null, t('managedDevicesHint'))),
        React.createElement('div', { className: 'dshRemoteManagedDevicesHeaderActions' },
          props.onAddDevice === undefined ? null : React.createElement('button', {
            type: 'button',
            className: 'dshRemoteManagedPrimary dshRemoteManagedAdd',
            disabled: props.disabled,
            onClick: props.onAddDevice,
          }, t('addMobileDevice')),
          React.createElement('button', {
            type: 'button',
            className: 'dshRemoteManagedRefresh',
            disabled: props.disabled || loading,
            'aria-label': t('managedDevicesRefresh'),
            onClick: () => void load(),
          }, loading ? t('loadingSettings') : t('managedDevicesRefresh')))),
      error === undefined ? null : React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error),
      notice === undefined ? null : React.createElement('p', { className: 'dshRemoteNotice', role: 'status' }, notice),
      devices.length === 0 && !loading
        ? React.createElement('p', { className: 'dshRemoteManagedEmpty' }, t('managedDevicesEmpty'))
        : React.createElement('div', { className: 'dshRemoteManagedDeviceList' }, ...deviceRows))
  }
}
