import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import {
  RemoteMarkdownImages,
  fetchRemoteMarkdownImage,
  isPrivateNetworkAddress,
  sniffRemoteImageMediaType,
} from '../src/remote-markdown-image.js'

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'remote-markdown-image-test-'))
  temporaryDirectories.push(path)
  return path
}

function assistantMessage(text: string, type = 'assistant/message') {
  return {
    records: [{
      event: {
        type,
        data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
      },
    }],
  }
}

describe('remote Markdown image projection', () => {
  it('stores one bounded Host copy and rewrites the assistant Markdown image', async () => {
    const root = await temporaryDirectory()
    const fetcher = vi.fn(async () => ({ bytes: png, mediaType: 'image/png' as const }))
    const images = new RemoteMarkdownImages(fetcher, root)
    const source = 'https://cdn.example.test/generated/shot.png?signature=one'
    const projected = await images.project('session-1', assistantMessage(`完成：\n![界面截图](${source})`), new AbortController().signal)
    const text = (projected as any).records[0].event.data.message.content[0].text as string
    const path = /!\[界面截图\]\(([^)]+)\)/u.exec(text)?.[1]
    expect(path).toMatch(/^\.dsh-remote-message-image\/[a-f0-9]{64}\/[a-f0-9]{64}\.png$/u)
    expect(text).not.toContain(source)
    const reference = images.resolve('session-1', path!)
    expect(reference).toBeDefined()
    expect(await readFile(reference!.hostPath)).toEqual(Buffer.from(png))
    expect(fetcher).toHaveBeenCalledOnce()
  })


  it('applies the projection to session/page responses returned to the mobile client', async () => {
    const root = await temporaryDirectory()
    const fetcher = vi.fn(async () => ({ bytes: png, mediaType: 'image/png' as const }))
    const images = new RemoteMarkdownImages(fetcher, root)
    const source = 'https://cdn.example.test/history.png'
    const dispatch = vi.fn(async () => ({ ok: true as const, value: assistantMessage(`历史图片：![图](${source})`) }))
    const gateway = {
      supportsCarrier: true,
      dispatch,
      open: vi.fn(),
      failure: () => ({ code: 'FAILED' }),
      dispose: vi.fn(),
    } as unknown as LocalTypertGateway
    const bridge = new HarnessRemoteBridge(gateway, vi.fn(), undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, images)
    const result = await bridge.call({
      endpoint: 'session/page',
      payload: { args: { request: { address: { kind: 'session', sessionId: 's1' } } } },
    })
    expect(result.ok).toBe(true)
    expect(JSON.stringify(result)).toContain('.dsh-remote-message-image/')
    expect(JSON.stringify(result)).not.toContain(source)
    await bridge.closeAll('completed')
  })

  it('deduplicates repeated URLs and leaves fenced code examples untouched', async () => {
    const root = await temporaryDirectory()
    const fetcher = vi.fn(async () => ({ bytes: png, mediaType: 'image/png' as const }))
    const images = new RemoteMarkdownImages(fetcher, root)
    const source = 'https://cdn.example.test/same.png'
    const original = `![图](${source})\n![图](${source})\n\`\`\`md\n![示例](${source})\n\`\`\``
    const projected = await images.project('session-1', assistantMessage(original), new AbortController().signal)
    const text = (projected as any).records[0].event.data.message.content[0].text as string
    expect(text.match(/\.dsh-remote-message-image\//gu)).toHaveLength(2)
    expect(text).toContain(`![示例](${source})`)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('keeps the authored Markdown when a download fails', async () => {
    const root = await temporaryDirectory()
    const fetcher = vi.fn(async () => { throw new Error('network failed') })
    const images = new RemoteMarkdownImages(fetcher, root)
    const value = assistantMessage('![图](https://cdn.example.test/unavailable.png)')
    await expect(images.project('session-1', value, new AbortController().signal)).resolves.toBe(value)
  })

  it('projects tool-result text as well as assistant messages', async () => {
    const root = await temporaryDirectory()
    const fetcher = vi.fn(async () => ({ bytes: png, mediaType: 'image/png' as const }))
    const images = new RemoteMarkdownImages(fetcher, root)
    const projected = await images.project('session-1', assistantMessage('![工具图](https://cdn.example.test/tool.png)', 'tool/result'),
      new AbortController().signal)
    expect(JSON.stringify(projected)).toContain('.dsh-remote-message-image/')
  })
})

describe('remote Markdown image network safety', () => {
  it('sniffs supported image bytes and rejects loopback/private addresses', () => {
    expect(sniffRemoteImageMediaType(png)).toBe('image/png')
    for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.1.1', '::1', 'fc00::1', 'fe80::1']) {
      expect(isPrivateNetworkAddress(address)).toBe(true)
    }
    expect(isPrivateNetworkAddress('8.8.8.8')).toBe(false)
    expect(isPrivateNetworkAddress('2606:4700:4700::1111')).toBe(false)
  })

  it('rejects non-HTTPS and loopback URLs before making a request', async () => {
    await expect(fetchRemoteMarkdownImage('http://example.test/a.png', new AbortController().signal)).rejects.toThrow('HTTPS')
    await expect(fetchRemoteMarkdownImage('https://127.0.0.1/a.png', new AbortController().signal)).rejects.toThrow('public')
    await expect(fetchRemoteMarkdownImage('https://[::1]/a.png', new AbortController().signal)).rejects.toThrow('public')
  })
})
