import { describe, expect, it, vi } from 'vitest'
import { CodexPeerBridge } from '../src/codex/peer-bridge.js'
import { AcpPeerBridge } from '../src/acp/peer-bridge.js'

describe('agent collaboration authorizers', () => {
  it('authorizes direct and transferred Codex mutations after stripping lease metadata', async () => {
    const call = vi.fn(async () => ({ turn: { id: 'turn-1' } }))
    const bridge = new CodexPeerBridge({ call } as never, { connectionId: 'codex-client' } as never, async () => undefined)
    const authorize = vi.fn()
    bridge.setCallAuthorizer(authorize)
    const request = {
      method: 'turn/start',
      params: { threadId: 'thread-1', input: [{ type: 'text', text: 'hello' }] },
      collaborationLease: { leaseId: 'lease-1', generation: 2 },
    }
    await expect(bridge.call(request)).resolves.toEqual({ turn: { id: 'turn-1' } })
    expect(authorize).toHaveBeenCalledWith(request)
    expect(call).toHaveBeenCalledWith('codex-client', {
      method: 'turn/start',
      params: { threadId: 'thread-1', input: [{ type: 'text', text: 'hello' }] },
    })

    const transferId = '00000000-0000-4000-8000-0000000000f1'
    const bytes = new TextEncoder().encode(JSON.stringify(request))
    bridge.openTransfer({ transferId, totalBytes: bytes.byteLength, totalChunks: 1 })
    bridge.appendTransfer({ transferId, index: 0, data: Buffer.from(bytes).toString('base64') })
    await expect(bridge.commitTransfer({ transferId })).resolves.toMatchObject({ kind: 'inline' })
    expect(authorize).toHaveBeenCalledTimes(2)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('authorizes ACP prompt mutations and keeps lease metadata off the upstream call', async () => {
    const call = vi.fn(async () => ({ stopReason: 'end_turn' }))
    const bridge = new AcpPeerBridge({ call } as never, { connectionId: 'acp-client' } as never, async () => undefined)
    const authorize = vi.fn()
    bridge.setCallAuthorizer(authorize)
    const request = {
      method: 'session/prompt',
      params: { backend: 'opencode', sessionId: 'session-1', prompt: [{ type: 'text', text: 'hello' }] },
      collaborationLease: { leaseId: 'lease-1', generation: 3 },
    }
    await expect(bridge.call(request)).resolves.toEqual({ stopReason: 'end_turn' })
    expect(authorize).toHaveBeenCalledWith(request)
    expect(call).toHaveBeenCalledWith('acp-client', {
      method: 'session/prompt',
      params: { backend: 'opencode', sessionId: 'session-1', prompt: [{ type: 'text', text: 'hello' }] },
    }, undefined)
  })
})
