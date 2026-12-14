import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { createRpcRequest, type RemoteWorkspaceTypeDescription } from '@dsh-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { SafeLogger } from '../src/logging.js'
import { RpcRouter } from '../src/rpc-router.js'
import type { PluginRouteBridge } from '../src/plugin-route-bridge.js'
import type { CodexPeerBridge } from '../src/codex/peer-bridge.js'
import type { AcpPeerBridge } from '../src/acp/peer-bridge.js'
import { CollaborationLeaseRegistry } from '../src/collaboration-lease-registry.js'

describe('RpcRouter', () => {
  it('rejects every retired ApiProxy entry point without invoking the Typert bridge', async () => {
    const call = vi.fn()
    const router = createRouter({ call })
    await runScenarios(['call', 'respond', 'stream.open', 'stream.close', 'transfer.open', 'transfer.chunk', 'transfer.commit', 'transfer.read', 'transfer.close'].map(suffix => ({
      name: suffix, run: async () => {
        const result = await router.handle(createRpcRequest(`harness.api.${suffix}` as Parameters<typeof createRpcRequest>[0], {}))
        expect(result).toMatchObject({ type: 'rpc.error', payload: { code: 'METHOD_NOT_FOUND' } })
      },
    })))
    expect(call).not.toHaveBeenCalled()
    const description = await router.handle(createRpcRequest('harness.transport.describe', {}))
    expect((description.payload as { result: { capabilities: string[] } }).result.capabilities.some(value => value.startsWith('harness.api.'))).toBe(false)
  })
  it('forwards only native Typert traffic', async () => {
    const call = vi.fn(async () => ({ rpcId: 'native-1', result: { ok: true, value: [] } }))
    const router = createRouter({ call })
    const response = await router.handle(createRpcRequest('harness.remote.call', {
      endpoint: 'session/list', payload: { args: {} },
    }))
    expect(call).toHaveBeenCalledWith({ endpoint: 'session/list', payload: { args: {} } })
    expect(response).toMatchObject({ type: 'rpc.response', payload: { result: { rpcId: 'native-1' } } })

    const legacy = await router.handle({
      v: 1, id: 'legacy-1', type: 'rpc.request', timestamp: Date.now(), payload: { method: 'sessions.list', params: {} },
    })
    expect(legacy).toMatchObject({ type: 'rpc.error', payload: { code: 'METHOD_NOT_FOUND' } })
    const unknown = await router.handle({
      v: 1, id: 'unknown-1', type: 'rpc.request', timestamp: Date.now(), payload: { method: 'shell.exec', params: {} },
    })
    expect(unknown).toMatchObject({ type: 'rpc.error', payload: { code: 'METHOD_NOT_FOUND' } })
  })

  it('denies owner-only RPC methods to a Host Share peer', async () => {
    const call = vi.fn(async () => ({ rpcId: 'share-read', result: { ok: true, value: [] } }))
    const router = createRouter({ call }, undefined, undefined, () => [
      'workspace.upload.v1', 'workspace.git.v1', 'agent.acp.pi.v1', 'harness.remote.v1', 'remote.collaboration.v1',
    ], undefined, undefined, undefined, undefined, undefined, {
      access: { observe: true, prompt: false },
    })
    const denied = await router.handle(createRpcRequest('codex.app.call', { endpoint: 'thread/list' }))
    expect(denied).toMatchObject({ type: 'rpc.error', payload: { code: 'REMOTE_ACCESS_DENIED' } })
    expect(call).not.toHaveBeenCalled()
    const allowed = await router.handle(createRpcRequest('harness.remote.call', {
      endpoint: 'session/list', payload: { args: {} },
    }))
    expect(allowed.type).toBe('rpc.response')
    expect(call).toHaveBeenCalledTimes(1)
    const acquire = await router.handle(createRpcRequest('collaboration.lease.acquire' as never, {}))
    expect(acquire).toMatchObject({ type: 'rpc.error', payload: { code: 'REMOTE_ACCESS_DENIED' } })
    const description = await router.handle(createRpcRequest('harness.transport.describe', {}))
    const capabilities = (description.payload as { result: { capabilities: string[] } }).result.capabilities
    expect(capabilities).toContain('harness.remote.v1')
    expect(capabilities).not.toContain('workspace.upload.v1')
    expect(capabilities).not.toContain('workspace.git.v1')
    expect(capabilities).not.toContain('agent.acp.pi.v1')
  })

  it('allows collaborator prompts only in read-only sessions with approvals disabled', async () => {
    const call = vi.fn(async () => ({ rpcId: 'collaborator-prompt', result: { ok: true, value: { accepted: true } } }))
    let permission: { sandbox: string; approval: string } | undefined = { sandbox: 'workspace-write', approval: 'ask' }
    const router = createRouter({ call }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      access: { observe: true, prompt: true },
    }, sessionId => sessionId === 'session-01' ? permission : undefined)
    const prompt = {
      endpoint: 'session/prompt',
      payload: { args: { sessionId: 'session-01', text: 'Summarize this session' } },
    }
    const denied = await router.handle(createRpcRequest('harness.remote.call', prompt))
    expect(denied).toMatchObject({ type: 'rpc.error', payload: { code: 'COLLABORATOR_READ_ONLY_REQUIRED' } })
    expect(call).not.toHaveBeenCalled()
    permission = { sandbox: 'read-only', approval: 'never' }
    const allowed = await router.handle(createRpcRequest('harness.remote.call', prompt))
    expect(allowed.type).toBe('rpc.response')
    expect(call).toHaveBeenCalledTimes(1)
    permission = { sandbox: 'read-only', approval: 'ask' }
    const approvalBlocked = await router.handle(createRpcRequest('harness.remote.call', prompt))
    expect(approvalBlocked).toMatchObject({ type: 'rpc.error', payload: { code: 'COLLABORATOR_READ_ONLY_REQUIRED' } })
  })

  it('returns only bounded guest interaction summaries inside the shared sessions', async () => {
    const attention = {
      list: () => ({
        revision: 9,
        digest: {} as never,
        items: [
          {
            id: 'owner-approval', backend: 'harness', mode: 'agent', sessionId: 'session-1',
            sessionTitle: 'Owner secret title', status: 'waiting_approval', summary: 'rm -rf /private', updatedAt: 100,
          },
          {
            id: 'owner-question', backend: 'harness', mode: 'agent', sessionId: 'session-1',
            sessionTitle: 'Owner secret title', status: 'waiting_question', summary: 'private answer', updatedAt: 90,
          },
          {
            id: 'outside', backend: 'harness', mode: 'agent', sessionId: 'session-outside',
            sessionTitle: 'Outside', status: 'waiting_approval', updatedAt: 300,
          },
          {
            id: 'running', backend: 'harness', mode: 'agent', sessionId: 'session-1',
            sessionTitle: 'Owner secret title', status: 'running', updatedAt: 400,
          },
        ],
      } as never),
      follow: vi.fn(), unfollow: vi.fn(), resolveToken: vi.fn(), ackUnread: vi.fn(), close: vi.fn(),
    } satisfies import('../src/attention-tracker.js').AttentionPeerRoute
    const router = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      access: { observe: true, prompt: true }, workspaceId: 'workspace-01', sessionIds: () => ['session-1'],
    }, () => ({ sandbox: 'read-only', approval: 'never' }), undefined, attention)

    const response = await router.handle(createRpcRequest('collaboration.interactions' as never, {}))
    expect(response).toMatchObject({
      type: 'rpc.response',
      payload: {
        result: {
          version: 1,
          revision: 9,
          interactions: [
            { sessionId: 'session-1', kind: 'approval', updatedAt: 100 },
            { sessionId: 'session-1', kind: 'question', updatedAt: 90 },
          ],
        },
      },
    })
    const wire = JSON.stringify(response)
    expect(wire).not.toMatch(/Owner secret title|rm -rf|private answer|session-outside/)
    const description = await router.handle(createRpcRequest('harness.transport.describe', {}))
    expect((description.payload as { result: { capabilities: string[] } }).result.capabilities)
      .toContain('remote.collaboration.interactions.v1')

    const hidden = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      access: { observe: false, prompt: false }, workspaceId: 'workspace-01', sessionIds: () => ['session-1'],
    }, undefined, undefined, attention)
    const denied = await hidden.handle(createRpcRequest('collaboration.interactions' as never, {}))
    expect(denied).toMatchObject({ type: 'rpc.error', payload: { code: 'REMOTE_ACCESS_DENIED' } })
  })

  it('caps guest interaction summaries and keeps the wire bounded', async () => {
    const sessions = Array.from({ length: 70 }, (_, index) => `session-${index}`)
    const attention = {
      list: () => ({
        revision: 11,
        digest: {} as never,
        items: sessions.map((sessionId, index) => ({
          id: `owner-${index}`,
          backend: 'harness',
          mode: 'agent',
          sessionId,
          sessionTitle: `Private title ${index}`,
          status: 'waiting_approval',
          summary: `Private command ${index}`,
          updatedAt: index,
        })),
      } as never),
      follow: vi.fn(), unfollow: vi.fn(), resolveToken: vi.fn(), ackUnread: vi.fn(), close: vi.fn(),
    } satisfies import('../src/attention-tracker.js').AttentionPeerRoute
    const router = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      access: { observe: true, prompt: false }, workspaceId: 'workspace-01', sessionIds: () => sessions,
    }, undefined, undefined, attention)

    const response = await router.handle(createRpcRequest('collaboration.interactions' as never, {}))
    const interactions = (response.payload as { result: { interactions: Array<{ sessionId: string; updatedAt: number }> } })
      .result.interactions
    expect(interactions).toHaveLength(64)
    expect(interactions[0]).toMatchObject({ sessionId: 'session-69', updatedAt: 69 })
    expect(interactions[63]).toMatchObject({ sessionId: 'session-6', updatedAt: 6 })
    expect(JSON.stringify(response).length).toBeLessThan(32_000)
    expect(JSON.stringify(response)).not.toMatch(/Private title|Private command/)
  })

  it('denies the owner-only file, terminal, plugin and approval matrix for a collaborator', async () => {
    const call = vi.fn(async () => ({ rpcId: 'must-not-run', result: { ok: true, value: {} } }))
    const router = createRouter({ call }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      access: { observe: true, prompt: true, editFiles: false, viewTerminal: false },
    }, () => ({ sandbox: 'read-only', approval: 'never' }))
    const directMethods = [
      'codex.app.call', 'agent.acp.call', 'loopback.call', 'harness.remote.transfer.open',
      'harness.remote.stream.open', 'session.transfer.export.open', 'workspace.git.status',
    ]
    for (const method of directMethods) {
      const response = await router.handle(createRpcRequest(method as never, {}))
      expect(response, method).toMatchObject({ type: 'rpc.error', payload: { code: 'REMOTE_ACCESS_DENIED' } })
    }
    const endpoints = [
      'workspaceFiles/read', 'workspaceFiles/stat', 'terminal/list', 'terminal/create', 'terminal/write',
      'settings/update', 'userQuestions/answer', '$events/result', 'remoteUploads/upload', 'fileUploads/upload',
    ]
    for (const endpoint of endpoints) {
      const response = await router.handle(createRpcRequest('harness.remote.call', {
        endpoint,
        payload: { args: { sessionId: 'session-01', path: '/tmp/secret' } },
      }))
      expect(response, endpoint).toMatchObject({ type: 'rpc.error', payload: { code: 'REMOTE_ACCESS_DENIED' } })
    }
    expect(call).not.toHaveBeenCalled()
  })

  it('allows bounded Workspace edits only for the editor share level', async () => {
    const apply = vi.fn(async () => ({ workspaceId: 'workspace-01', path: 'note.txt', bytes: 2, version: 'v2' }))
    const fileEdit = { apply } as unknown as import('../src/workspace-file-edit.js').WorkspaceFileEditHost
    const request = createRpcRequest('workspace.edit.apply' as never, {
      workspaceId: 'workspace-01', path: 'note.txt', content: 'ok', expectedVersion: 'v1',
    })
    const viewer = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      access: { observe: true, prompt: false, editFiles: false }, workspaceId: 'workspace-01',
    }, undefined, fileEdit)
    expect(await viewer.handle(request)).toMatchObject({ type: 'rpc.error', payload: { code: 'REMOTE_ACCESS_DENIED' } })
    const editor = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      access: { observe: true, prompt: true, editFiles: true }, workspaceId: 'workspace-01',
    }, () => ({ sandbox: 'read-only', approval: 'never' }), fileEdit)
    expect((await editor.handle(request)).type).toBe('rpc.response')
    expect(apply).toHaveBeenCalledWith({
      workspaceId: 'workspace-01', path: 'note.txt', content: 'ok', expectedVersion: 'v1',
    }, 'workspace-01')
  })

  it('describes only the Host transports available on this encrypted connection', async () => {
    const capabilities = () => ['transport.relay', 'harness.remote.v1']
    const router = createRouter({}, undefined, undefined, capabilities)

    const response = await router.handle(createRpcRequest('harness.transport.describe', {}))

    expect(response).toMatchObject({
      type: 'rpc.response',
      payload: { result: { capabilities: ['transport.relay', 'harness.remote.v1', 'remote.history.compact.v1'] } },
    })
    const invalid = await router.handle(createRpcRequest('harness.transport.describe', { extra: true }))
    expect(invalid).toMatchObject({ type: 'rpc.error', payload: { code: 'INVALID_MESSAGE' } })
  })

  it('serves collaboration lease describe, acquire, renew and release on the authenticated route', async () => {
    const leases = new CollaborationLeaseRegistry()
    const alice = { connectionId: 'alice-connection', deviceId: 'alice-phone', displayName: 'Alice' }
    const bob = { connectionId: 'bob-connection', deviceId: 'bob-phone', displayName: 'Bob' }
    const aliceRouter = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, { leases, holder: alice, peerCount: () => 2, publishEvent: vi.fn(async () => undefined), peers: () => [alice, bob], takeoverTurn: vi.fn(async () => undefined) })
    const bobRouter = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, { leases, holder: bob, peerCount: () => 2, publishEvent: vi.fn(async () => undefined), peers: () => [alice, bob], takeoverTurn: vi.fn(async () => undefined) })

    const acquired = await aliceRouter.handle(createRpcRequest('collaboration.lease.acquire', {
      resource: 'session-turn', resourceId: 'session-1', expectedGeneration: 0,
    }))
    expect(acquired).toMatchObject({
      type: 'rpc.response',
      payload: { result: { generation: 1, resource: 'session-turn', holder: alice, state: 'active' } },
    })
    const lease = (acquired.payload as { result: { leaseId: string; generation: number } }).result

    const occupied = await bobRouter.handle(createRpcRequest('collaboration.lease.acquire', {
      resource: 'session-turn', resourceId: 'session-1', expectedGeneration: 1,
    }))
    expect(occupied).toMatchObject({ type: 'rpc.error', payload: { code: 'SESSION_LEASE_OWNED' } })

    const described = await bobRouter.handle(createRpcRequest('collaboration.describe', {}))
    expect(described).toMatchObject({
      type: 'rpc.response',
      payload: { result: { version: 1, self: bob, limits: { maxWritersPerSession: 1 }, leases: [{ holder: alice }] } },
    })

    const renewed = await aliceRouter.handle(createRpcRequest('collaboration.lease.renew', {
      leaseId: lease.leaseId, generation: lease.generation, ttlMs: 60_000,
    }))
    expect(renewed).toMatchObject({ type: 'rpc.response', payload: { result: { leaseId: lease.leaseId } } })

    const released = await aliceRouter.handle(createRpcRequest('collaboration.lease.release', {
      leaseId: lease.leaseId, generation: lease.generation,
    }))
    expect(released).toMatchObject({ type: 'rpc.response', payload: { result: { leaseId: lease.leaseId, released: true } } })
    expect(await leases.active('session-turn', 'session-1')).toEqual([])

    const stale = await bobRouter.handle(createRpcRequest('collaboration.lease.acquire', {
      resource: 'session-turn', resourceId: 'session-1', expectedGeneration: 0,
    }))
    expect(stale).toMatchObject({ type: 'rpc.error', payload: { code: 'SESSION_LEASE_EXPIRED' } })
  })

  it('requires the owning turn lease for session mutations when multiple clients are connected', async () => {
    const leases = new CollaborationLeaseRegistry()
    const alice = { connectionId: 'alice-connection', deviceId: 'alice-phone', displayName: 'Alice' }
    const bob = { connectionId: 'bob-connection', deviceId: 'bob-phone', displayName: 'Bob' }
    const aliceCall = vi.fn(async () => ({ ok: true, value: { accepted: true } }))
    const bobCall = vi.fn(async () => ({ ok: true, value: { accepted: true } }))
    const aliceRouter = createRouter({ call: aliceCall }, undefined, undefined, undefined, undefined, undefined, undefined, { leases, holder: alice, peerCount: () => 2, publishEvent: vi.fn(async () => undefined), peers: () => [alice, bob], takeoverTurn: vi.fn(async () => undefined) })
    const bobRouter = createRouter({ call: bobCall }, undefined, undefined, undefined, undefined, undefined, undefined, { leases, holder: bob, peerCount: () => 2, publishEvent: vi.fn(async () => undefined), peers: () => [alice, bob], takeoverTurn: vi.fn(async () => undefined) })
    const acquired = await aliceRouter.handle(createRpcRequest('collaboration.lease.acquire', {
      resource: 'session-turn', resourceId: 'session-1', expectedGeneration: 0,
    }))
    const lease = (acquired.payload as { result: { leaseId: string; generation: number } }).result
    const prompt = {
      endpoint: 'session/prompt',
      payload: { args: { sessionId: 'session-1', prompt: 'hello' } },
    }
    const leaseReference = { leaseId: lease.leaseId, generation: lease.generation }

    const missing = await bobRouter.handle(createRpcRequest('harness.remote.call', prompt))
    expect(missing).toMatchObject({ type: 'rpc.error', payload: { code: 'SESSION_LEASE_REQUIRED' } })
    expect(bobCall).not.toHaveBeenCalled()

    const wrongHolder = await bobRouter.handle(createRpcRequest('harness.remote.call', {
      ...prompt,
      collaborationLease: leaseReference,
    }))
    expect(wrongHolder).toMatchObject({ type: 'rpc.error', payload: { code: 'INVALID_LEASE' } })
    expect(bobCall).not.toHaveBeenCalled()

    const accepted = await aliceRouter.handle(createRpcRequest('harness.remote.call', {
      ...prompt,
      collaborationLease: leaseReference,
    }))
    expect(accepted).toMatchObject({ type: 'rpc.response', payload: { result: { ok: true } } })
    expect(aliceCall).toHaveBeenCalledWith({
      endpoint: 'session/prompt',
      payload: { args: { sessionId: 'session-1', prompt: 'hello' } },
      collaborationLease: leaseReference,
    })
  })

  it('requires a terminal-input lease for terminal writes and resizes', async () => {
    const leases = new CollaborationLeaseRegistry()
    const alice = { connectionId: 'alice-connection', deviceId: 'alice-phone' }
    const call = vi.fn(async () => ({ ok: true, value: { accepted: true } }))
    const router = createRouter({ call }, undefined, undefined, undefined, undefined, undefined, undefined, {
      leases,
      holder: alice,
      peerCount: () => 2,
      publishEvent: vi.fn(async () => undefined),
      peers: () => [alice],
      takeoverTurn: vi.fn(async () => undefined),
    })
    const acquired = await router.handle(createRpcRequest('collaboration.lease.acquire', {
      resource: 'terminal-input', resourceId: 'codex:term-1', expectedGeneration: 0,
    }))
    const lease = (acquired.payload as { result: { leaseId: string; generation: number } }).result
    const terminal = {
      endpoint: 'terminal/write',
      payload: { args: { agentId: 'codex', id: 'term-1', data: 'pwd\n' } },
    }
    const missing = await router.handle(createRpcRequest('harness.remote.call', terminal))
    expect(missing).toMatchObject({ type: 'rpc.error', payload: { code: 'TERMINAL_LEASE_REQUIRED' } })
    expect(call).not.toHaveBeenCalled()
    const accepted = await router.handle(createRpcRequest('harness.remote.call', {
      ...terminal,
      collaborationLease: { leaseId: lease.leaseId, generation: lease.generation },
    }))
    expect(accepted).toMatchObject({ type: 'rpc.response' })
    expect(call).toHaveBeenCalledOnce()
  })

  it('interrupts the Harness turn before handing its lease to the takeover client', async () => {
    const leases = new CollaborationLeaseRegistry()
    const alice = { connectionId: 'alice-connection', deviceId: 'alice-phone' }
    const bob = { connectionId: 'bob-connection', deviceId: 'bob-phone' }
    const takeoverTurn = vi.fn(async () => undefined)
    const aliceRouter = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, {
      leases, holder: alice, peerCount: () => 2, publishEvent: vi.fn(async () => undefined),
      peers: () => [alice, bob], takeoverTurn: vi.fn(async () => undefined),
    })
    const bobRouter = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, {
      leases, holder: bob, peerCount: () => 2, publishEvent: vi.fn(async () => undefined),
      peers: () => [alice, bob], takeoverTurn,
    })
    const acquired = await aliceRouter.handle(createRpcRequest('collaboration.lease.acquire', {
      resource: 'session-turn', resourceId: 'session-1', expectedGeneration: 0,
    }))
    const lease = (acquired.payload as { result: { leaseId: string; generation: number } }).result
    const taken = await bobRouter.handle(createRpcRequest('collaboration.lease.takeover', {
      leaseId: lease.leaseId,
      generation: lease.generation,
    }))
    expect(taken).toMatchObject({
      type: 'rpc.response',
      payload: { result: { generation: 2, holder: bob, resourceId: 'session-1', state: 'active' } },
    })
    expect(takeoverTurn).toHaveBeenCalledWith('session-1')
    expect(leases.active('session-turn', 'session-1')).toHaveLength(1)
    expect(leases.active('session-turn', 'session-1')[0]).toMatchObject({ holder: bob, generation: 2 })
  })

  it('follows collaboration revisions and stops pushing after unfollow', async () => {
    const leases = new CollaborationLeaseRegistry()
    const alice = { connectionId: 'alice-connection', deviceId: 'alice-phone' }
    const publishEvent = vi.fn(async () => undefined)
    const router = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, {
      leases,
      holder: alice,
      peerCount: () => 2,
      publishEvent,
      peers: () => [alice],
      takeoverTurn: vi.fn(async () => undefined),
    })
    const followed = await router.handle(createRpcRequest('collaboration.follow', {}))
    expect(followed).toMatchObject({
      type: 'rpc.response',
      payload: { result: { version: 1, revision: 0, self: alice, streamId: expect.any(String) } },
    })
    await router.handle(createRpcRequest('collaboration.lease.acquire', {
      resource: 'session-turn', resourceId: 'session-1', expectedGeneration: 0,
    }))
    expect(publishEvent).toHaveBeenCalledWith(expect.objectContaining({
      revision: 1,
      type: 'lease.acquired',
      lease: expect.objectContaining({ resourceId: 'session-1', state: 'active' }),
    }))
    await router.handle(createRpcRequest('collaboration.unfollow', {}))
    publishEvent.mockClear()
    await router.handle(createRpcRequest('collaboration.lease.release', {
      leaseId: (await leases.active())[0]!.leaseId,
      generation: 1,
    }))
    expect(publishEvent).not.toHaveBeenCalled()
  })

  it('requires the owning lease for Codex turn mutations in multi-client mode', async () => {
    const leases = new CollaborationLeaseRegistry()
    const alice = { connectionId: 'alice-connection', deviceId: 'alice-phone' }
    let authorize: ((request: { method: string; params: unknown; collaborationLease?: { leaseId: string; generation: number } }) => void) | undefined
    const domainCall = vi.fn(async () => ({ turn: { id: 'turn-1' } }))
    const codexCall = vi.fn(async (input: unknown) => {
      authorize?.(input as { method: string; params: unknown })
      return domainCall()
    })
    const codex = {
      call: codexCall,
      closeAll: vi.fn(async () => undefined),
      setCallAuthorizer: (next: typeof authorize) => { authorize = next },
    } as unknown as CodexPeerBridge
    const router = createRouter({}, undefined, undefined, undefined, codex, undefined, undefined, {
      leases,
      holder: alice,
      peerCount: () => 2,
      publishEvent: vi.fn(async () => undefined),
      peers: () => [alice],
      takeoverTurn: vi.fn(async () => undefined),
    })
    const acquired = await router.handle(createRpcRequest('collaboration.lease.acquire', {
      resource: 'session-turn', resourceId: 'thread-1', expectedGeneration: 0,
    }))
    const lease = (acquired.payload as { result: { leaseId: string; generation: number } }).result
    const request = {
      method: 'turn/start',
      params: { threadId: 'thread-1', input: [{ type: 'text', text: 'hello' }] },
    }
    const missing = await router.handle(createRpcRequest('codex.app.call', request))
    expect(missing).toMatchObject({ type: 'rpc.error', payload: { code: 'SESSION_LEASE_REQUIRED' } })
    expect(domainCall).not.toHaveBeenCalled()

    const accepted = await router.handle(createRpcRequest('codex.app.call', {
      ...request,
      collaborationLease: { leaseId: lease.leaseId, generation: lease.generation },
    }))
    expect(accepted).toMatchObject({ type: 'rpc.response', payload: { result: { turn: { id: 'turn-1' } } } })
    expect(codexCall).toHaveBeenCalledWith({
      ...request,
      collaborationLease: { leaseId: lease.leaseId, generation: lease.generation },
    })
    expect(domainCall).toHaveBeenCalledOnce()
  })

  it('requires the owning lease for ACP prompt mutations in multi-client mode', async () => {
    const leases = new CollaborationLeaseRegistry()
    const alice = { connectionId: 'alice-connection', deviceId: 'alice-phone' }
    let authorize: ((request: { method: string; params: unknown; collaborationLease?: { leaseId: string; generation: number } }) => void) | undefined
    const domainCall = vi.fn(async () => ({ stopReason: 'end_turn' }))
    const acpCall = vi.fn(async (input: unknown) => {
      authorize?.(input as { method: string; params: unknown })
      return domainCall()
    })
    const acp = {
      call: acpCall,
      closeAll: vi.fn(async () => undefined),
      setCallAuthorizer: (next: typeof authorize) => { authorize = next },
    } as unknown as AcpPeerBridge
    const router = createRouter({}, undefined, undefined, undefined, undefined, undefined, undefined, {
      leases,
      holder: alice,
      peerCount: () => 2,
      publishEvent: vi.fn(async () => undefined),
      peers: () => [alice],
      takeoverTurn: vi.fn(async () => undefined),
    }, acp)
    const acquired = await router.handle(createRpcRequest('collaboration.lease.acquire', {
      resource: 'session-turn', resourceId: 'acp-session', expectedGeneration: 0,
    }))
    const lease = (acquired.payload as { result: { leaseId: string; generation: number } }).result
    const request = {
      method: 'session/prompt',
      params: { backend: 'opencode', sessionId: 'acp-session', prompt: [{ type: 'text', text: 'hello' }] },
    }
    const missing = await router.handle(createRpcRequest('agent.acp.call', request))
    expect(missing).toMatchObject({ type: 'rpc.error', payload: { code: 'SESSION_LEASE_REQUIRED' } })
    expect(domainCall).not.toHaveBeenCalled()

    const accepted = await router.handle(createRpcRequest('agent.acp.call', {
      ...request,
      collaborationLease: { leaseId: lease.leaseId, generation: lease.generation },
    }))
    expect(accepted).toMatchObject({ type: 'rpc.response', payload: { result: { stopReason: 'end_turn' } } })
    expect(acpCall).toHaveBeenCalledWith({
      ...request,
      collaborationLease: { leaseId: lease.leaseId, generation: lease.generation },
    })
    expect(domainCall).toHaveBeenCalledOnce()
  })

  it('closes native streams with the peer connection', async () => {
    const closeAll = vi.fn(async () => undefined)
    const router = createRouter({ closeAll })
    await router.closePeerStreams()
    expect(closeAll).toHaveBeenCalledOnce()
  })

  it('routes only the explicit bounded Harness API transfer operations', async () => {
    const openTransfer = vi.fn(() => ({ opened: true, transferId: 'image-1' }))
    const appendTransfer = vi.fn(() => ({ accepted: true, transferId: 'image-1', index: 0 }))
    const router = createRouter({ openTransfer, appendTransfer })
    const opened = await router.handle(createRpcRequest('harness.remote.transfer.open', {
      transferId: 'image-1', totalBytes: 3, totalChunks: 1,
    }))
    const chunked = await router.handle(createRpcRequest('harness.remote.transfer.chunk', {
      transferId: 'image-1', index: 0, data: 'YWJj',
    }))
    expect(openTransfer).toHaveBeenCalledOnce()
    expect(appendTransfer).toHaveBeenCalledOnce()
    expect(opened).toMatchObject({ type: 'rpc.response', payload: { result: { opened: true } } })
    expect(chunked).toMatchObject({ type: 'rpc.response', payload: { result: { accepted: true } } })
  })

  it('does not log errors returned by Host bridges', async () => {
    const secret = 'prompt=/home/user/private.ts token=sk-secret'
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as SafeLogger
    const router = createRouter({ call: vi.fn(async () => { throw new Error(secret) }) }, undefined, logger)

    const response = await router.handle(createRpcRequest('harness.remote.call', {
      method: 'session.list', rpcId: 'native-secret', payload: {},
    }))

    expect(response).toMatchObject({ type: 'rpc.error', payload: { code: 'INTERNAL_ERROR' } })
    expect(logger.warn).toHaveBeenCalledWith('host rpc failed', expect.objectContaining({
      method: 'harness.remote.call',
      code: 'INTERNAL_ERROR',
    }))
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(secret)
  })

  it('routes Codex only through the optional independent domain bridge', async () => {
    const call = vi.fn(async () => ({ data: [] }))
    const closeAll = vi.fn(async () => undefined)
    const codex = { call, closeAll } as unknown as CodexPeerBridge
    const router = createRouter({}, undefined, undefined, () => ['codex.appserver.v1'], codex)

    const response = await router.handle(createRpcRequest('codex.app.call', {
      method: 'thread/list', params: {},
    }))
    expect(call).toHaveBeenCalledWith({ method: 'thread/list', params: {} })
    expect(response).toMatchObject({ type: 'rpc.response', payload: { result: { data: [] } } })
    await router.closePeerStreams()
    expect(closeAll).toHaveBeenCalledOnce()

    const disabled = createRouter()
    const unavailable = await disabled.handle(createRpcRequest('codex.app.call', {
      method: 'thread/list', params: {},
    }))
    expect(unavailable).toMatchObject({ type: 'rpc.error', payload: { code: 'FEATURE_NOT_SUPPORTED' } })
  })

  it('describes workspace types without leaking paths or inventing readiness', async () => {
    await runScenarios([
      {
        name: 'describes workspace types when supported and avoids leaking project paths or session contents',
        run: async () => {
          const capabilities = () => ['transport.relay', 'codex.appserver.v1', 'codex.appserver.transfer.v1']
          const workspaceTypes = () => [
            {
              id: 'codex',
              name: 'CodeX',
              capability: 'codex.appserver.v1',
              available: true,
              projectPath: '/private/workspace',
              prompt: 'private prompt',
              fileContent: 'private source',
              toolOutput: 'private output',
            },
          ]
          const router = createRouter({}, undefined, undefined, capabilities, undefined, workspaceTypes)

          const response = await router.handle(createRpcRequest('harness.transport.describe', {}))
          expect(response).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: ['transport.relay', 'codex.appserver.v1', 'codex.appserver.transfer.v1', 'remote.history.compact.v1'],
                workspaceTypes: [
                  {
                    id: 'codex',
                    name: 'CodeX',
                    capability: 'codex.appserver.v1',
                    available: true,
                  },
                ],
              },
            },
          })

          const result = (response.payload as { result: Record<string, unknown> }).result
          // Guarantee no leaking of project path, prompt, file content, or tool output
          const serialized = JSON.stringify(result)
          expect(serialized).not.toMatch(
            /(\/|\\)Users|(\/|\\)home|prompt|output|projectPath|fileContent|private|cwd/i,
          )
          expect(Object.keys(result)).toEqual(['capabilities', 'workspaceTypes'])
          const types = result.workspaceTypes as Array<Record<string, unknown>>
          expect(types).toHaveLength(1)
          expect(Object.keys(types[0])).toEqual(['id', 'name', 'capability', 'available'])
        },
      },
      {
        name: 'omits or returns empty workspace types when CodeX is unavailable or negotiation fails',
        run: async () => {
          const router = createRouter(
            {},
            undefined,
            undefined,
            () => ['transport.relay', 'harness.remote.v1'],
            undefined,
            () => [],
          )
          const response = await router.handle(createRpcRequest('harness.transport.describe', {}))
          expect(response).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: ['transport.relay', 'harness.remote.v1', 'remote.history.compact.v1'],
                workspaceTypes: [],
              },
            },
          })
        },
      },
      {
        name: 'preserves legacy capability declaration when workspaceTypes provider is omitted',
        run: async () => {
          const router = createRouter({}, undefined, undefined, () => ['transport.relay', 'codex.appserver.v1'])
          const response = await router.handle(createRpcRequest('harness.transport.describe', {}))
          expect(response).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: ['transport.relay', 'codex.appserver.v1', 'remote.history.compact.v1'],
              },
            },
          })
          expect(
            (response.payload as { result: Record<string, unknown> }).result.workspaceTypes,
          ).toBeUndefined()
        },
      },
      {
        name: 'safely handles malformed workspaceTypes without crashing the Host',
        run: async () => {
          const malformed = () =>
            [
              { id: 'codex', name: 'CodeX', capability: 'codex.appserver.v1', available: true },
              { id: 123, name: 'Invalid' },
              null,
              'malformed string entry',
            ] as unknown as RemoteWorkspaceTypeDescription[]
          const router = createRouter(
            {},
            undefined,
            undefined,
            () => ['codex.appserver.v1'],
            undefined,
            malformed,
          )
          const response = await router.handle(createRpcRequest('harness.transport.describe', {}))
          expect(response).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: ['codex.appserver.v1', 'remote.history.compact.v1'],
                workspaceTypes: [
                  {
                    id: 'codex',
                    name: 'CodeX',
                    capability: 'codex.appserver.v1',
                    available: true,
                  },
                ],
              },
            },
          })

          const throwing = () => {
            throw new Error('Querying workspace types failed')
          }
          const throwingRouter = createRouter(
            {},
            undefined,
            undefined,
            () => ['codex.appserver.v1'],
            undefined,
            throwing,
          )
          const throwingResponse = await throwingRouter.handle(
            createRpcRequest('harness.transport.describe', {}),
          )
          expect(throwingResponse).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: ['codex.appserver.v1', 'remote.history.compact.v1'],
                workspaceTypes: [],
              },
            },
          })
        },
      },
    ])
  }, 20000)

  it('routes plugin.route.call only when the Host provides the bridge', async () => {
    const call = vi.fn(async () => ({ status: 200, json: { ok: true } }))
    const pluginRoute = { call } as unknown as PluginRouteBridge
    const router = createRouter({}, undefined, undefined, () => ['plugin.route.v1'], undefined, undefined, pluginRoute)
    const response = await router.handle(createRpcRequest('plugin.route.call', { route: 'api/bot', body: {} }))
    expect(call).toHaveBeenCalledWith({ route: 'api/bot', body: {} })
    expect(response).toMatchObject({
      type: 'rpc.response',
      payload: { result: { status: 200, json: { ok: true } } },
    })

    const disabled = createRouter()
    const unavailable = await disabled.handle(createRpcRequest('plugin.route.call', { route: 'api/bot', body: {} }))
    expect(unavailable).toMatchObject({ type: 'rpc.error', payload: { code: 'FEATURE_NOT_SUPPORTED' } })
  })

  it('logs sanitized endpoint on host rpc ok for harness.remote.call while omitting upload/git/transfer routes', async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as SafeLogger
    const workspaceUpload = {
      call: vi.fn(async () => ({ accepted: true })),
      closeAll: vi.fn(async () => undefined),
    }
    const sessionTransfer = {
      capabilities: () => [],
      call: vi.fn(async () => ({ ok: true })),
      close: vi.fn(),
    }
    const workspaceGit = {
      status: vi.fn(async () => ({ branch: 'main' })),
      diff: vi.fn(async () => ({ files: [] })),
      closeAll: vi.fn(async () => undefined),
    }
    const router = new RpcRouter(
      undefined,
      logger,
      undefined,
      { call: vi.fn(async () => ({ ok: true, value: { items: [] } })), closeAll: vi.fn(async () => undefined) } as unknown as HarnessRemoteBridge,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      workspaceUpload as never,
      undefined,
      undefined,
      undefined,
      sessionTransfer as never,
      undefined,
      undefined,
      undefined,
      workspaceGit as never,
    )

    await router.handle(createRpcRequest('harness.remote.call', {
      endpoint: 'session/list',
      payload: { args: { secretTitle: 'do-not-log' } },
    }))
    expect(logger.info).toHaveBeenCalledWith('host rpc ok', expect.objectContaining({
      method: 'harness.remote.call',
      endpoint: 'session/list',
      durationMs: expect.any(Number),
    }))

    vi.mocked(logger.info).mockClear()
    await router.handle(createRpcRequest('workspace.upload.open' as never, {
      endpoint: 'secret/upload-endpoint',
      sessionId: 's1',
    }))
    await router.handle(createRpcRequest('workspace.git.status' as never, {
      endpoint: 'secret/git-endpoint',
      sessionId: 's1',
    }))
    await router.handle(createRpcRequest('session.transfer.import.open' as never, {
      endpoint: 'secret/transfer-endpoint',
      workspaceId: 'ws-1',
    }))

    const infoCalls = vi.mocked(logger.info).mock.calls
    expect(infoCalls).toHaveLength(3)
    for (const [message, meta] of infoCalls) {
      expect(message).toBe('host rpc ok')
      expect(meta).not.toHaveProperty('endpoint')
    }
    expect(JSON.stringify(infoCalls)).not.toMatch(/secret\/(upload|git|transfer)-endpoint|do-not-log/)
  })
})

function createRouter(
  overrides: Record<string, unknown> = {},
  _reserved?: undefined,
  logger?: SafeLogger,
  capabilities?: () => readonly string[],
  codex?: CodexPeerBridge,
  workspaceTypes?: () => readonly RemoteWorkspaceTypeDescription[],
  pluginRoute?: PluginRouteBridge,
  collaboration?: import('../src/collaboration-lease-registry.js').CollaborationPeerRoute,
  acp?: AcpPeerBridge,
  guestAccess?: {
    readonly access: Readonly<Record<string, boolean>>
    readonly workspaceId?: string
    readonly sessionIds?: () => readonly string[]
  },
  guestSessionPermission?: (sessionId: string) => { readonly sandbox: string; readonly approval: string } | undefined,
  fileEdit?: import('../src/workspace-file-edit.js').WorkspaceFileEditHost,
  attention?: import('../src/attention-tracker.js').AttentionPeerRoute,
): RpcRouter {
  let authorize: ((request: unknown) => void) | undefined
  const call = overrides.call
  const bridge = Object.keys(overrides).length === 0 ? undefined : {
    closeAll: vi.fn(async () => undefined),
    ...overrides,
    ...(typeof call !== 'function' ? {} : {
      call: async (input: unknown) => {
        authorize?.(input)
        return call(input)
      },
    }),
    setCallAuthorizer: (next: (request: unknown) => void) => { authorize = next },
  } as unknown as HarnessRemoteBridge
  return new RpcRouter(
    undefined, logger, undefined, bridge, capabilities, codex, acp, undefined,
    workspaceTypes, pluginRoute, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, attention, collaboration, guestAccess, guestSessionPermission, fileEdit,
  )
}
