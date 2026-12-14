import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REMOTE_MESSAGE_IMAGE_PREFIX } from './message-file-attachment.js'

export type RemoteImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface RemoteMarkdownImageReference {
  path: string
  hostPath: string
  bytes: number
  mediaType: RemoteImageMediaType
}

export interface FetchedRemoteMarkdownImage {
  bytes: Uint8Array
  mediaType: RemoteImageMediaType
}

export type RemoteMarkdownImageFetcher = (
  source: string,
  signal: AbortSignal,
) => Promise<FetchedRemoteMarkdownImage>

const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_IMAGES_PER_MESSAGE = 8
const MAX_REDIRECTS = 3
const FETCH_TIMEOUT_MS = 8_000
const MAX_CACHE_BYTES = 512 * 1024 * 1024
const MAX_CACHE_FILES = 512
const MAX_REFERENCES = 4096
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000
const SUPPORTED_MEDIA_TYPES = new Set<RemoteImageMediaType>([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
])
const MARKDOWN_IMAGE = /!\[([^\]\n]*)\]\((https:\/\/[^\s)]+)(\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/gu
const PROJECTED_EVENT_TYPES = new Set(['assistant/message', 'tool/result'])

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function normalizeMediaType(value: string | null): RemoteImageMediaType | undefined {
  const mediaType = value?.split(';', 1)[0]?.trim().toLocaleLowerCase()
  if (mediaType === 'image/jpg') return 'image/jpeg'
  return mediaType !== undefined && SUPPORTED_MEDIA_TYPES.has(mediaType as RemoteImageMediaType)
    ? mediaType as RemoteImageMediaType : undefined
}

/** Verify the encoded bytes rather than trusting a CDN content-type header. */
export function sniffRemoteImageMediaType(bytes: Uint8Array): RemoteImageMediaType | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e
    && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6) {
    const ascii = String.fromCharCode(...bytes.subarray(0, 6))
    if (ascii === 'GIF87a' || ascii === 'GIF89a') return 'image/gif'
    if (ascii.slice(0, 4) === 'RIFF' && bytes.length >= 12
      && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return 'image/webp'
  }
  return undefined
}

export function isPrivateNetworkAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const octets = address.split('.').map(Number)
    if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return true
    const [a, b, c] = octets as [number, number, number, number]
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113)
      || a >= 224
  }
  if (isIP(address) === 6) {
    const normalized = address.toLocaleLowerCase()
    if (normalized === '::' || normalized === '::1') return true
    if (normalized.startsWith('::ffff:')) return isPrivateNetworkAddress(normalized.slice('::ffff:'.length))
    const first = Number.parseInt(normalized.split(':', 1)[0] || '0', 16)
    return (first & 0xfe00) === 0xfc00
      || (first & 0xffc0) === 0xfe80
      || (first & 0xff00) === 0xff00
      || normalized.startsWith('2001:db8:')
  }
  return true
}

async function assertSafeRemoteImageUrl(value: string | URL): Promise<URL> {
  let url: URL
  try { url = value instanceof URL ? new URL(value) : new URL(value) }
  catch { throw new Error('Invalid remote image URL') }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== ''
    || url.hash !== '' || url.href.length > 4096) {
    throw new Error('Remote images require a bounded credential-free HTTPS URL')
  }
  if (url.port !== '' && url.port !== '443') throw new Error('Remote images require the HTTPS default port')
  const hostname = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '').toLocaleLowerCase()
  if (hostname === '' || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new Error('Remote image hosts must be public')
  }
  if (isIP(hostname) !== 0) {
    if (isPrivateNetworkAddress(hostname)) throw new Error('Remote image hosts must be public')
    return url
  }
  const addresses = await lookup(hostname, { all: true, verbatim: true })
  if (addresses.length === 0 || addresses.some(entry => isPrivateNetworkAddress(entry.address))) {
    throw new Error('Remote image hosts must resolve only to public addresses')
  }
  return url
}

async function readBoundedBody(response: Response): Promise<Uint8Array> {
  const declaredLength = response.headers.get('content-length')
  if (declaredLength !== null) {
    const length = Number(declaredLength)
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_IMAGE_BYTES) {
      throw new Error('Remote image exceeds the byte limit')
    }
  }
  if (response.body === null) throw new Error('Remote image has no body')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) break
      total += item.value.byteLength
      if (total > MAX_IMAGE_BYTES) throw new Error('Remote image exceeds the byte limit')
      chunks.push(item.value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** Fetch one public HTTPS image through a bounded, no-credential, no-referrer request. */
export const fetchRemoteMarkdownImage: RemoteMarkdownImageFetcher = async (source, signal) => {
  let url = await assertSafeRemoteImageUrl(source)
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  const combined = AbortSignal.any([signal, timeout])
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      referrerPolicy: 'no-referrer',
      credentials: 'omit',
      headers: { accept: 'image/png,image/jpeg,image/webp,image/gif' },
      signal: combined,
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (location === null || redirect === MAX_REDIRECTS) throw new Error('Remote image redirect limit exceeded')
      url = await assertSafeRemoteImageUrl(new URL(location, url))
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Remote image request failed with status ${response.status}`)
    }
    const declared = response.headers.get('content-type')
    const contentType = normalizeMediaType(declared)
    if (declared !== null && declared.split(';', 1)[0]?.trim().toLocaleLowerCase() !== 'application/octet-stream'
      && contentType === undefined) {
      await response.body?.cancel()
      throw new Error('Remote image content-type is unsupported')
    }
    const bytes = await readBoundedBody(response)
    const mediaType = sniffRemoteImageMediaType(bytes)
    if (mediaType === undefined) throw new Error('Remote image bytes are unsupported')
    if (contentType !== undefined && contentType !== mediaType) throw new Error('Remote image content-type does not match its bytes')
    return { bytes, mediaType }
  }
  throw new Error('Remote image redirect limit exceeded')
}

function extension(mediaType: RemoteImageMediaType): string {
  return mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice('image/'.length)
}

function key(sessionId: string, path: string): string {
  return JSON.stringify([sessionId, path])
}

/** Per-connection index of bounded, temporary Markdown image objects. */
export class RemoteMarkdownImages {
  private readonly references = new Map<string, { hostPath: string; bytes: number }>()

  constructor(
    private readonly fetcher: RemoteMarkdownImageFetcher = fetchRemoteMarkdownImage,
    private readonly root = join(tmpdir(), 'dsh-remote-markdown-images-v1'),
  ) {}

  async project(sessionId: string, value: unknown, signal: AbortSignal): Promise<unknown> {
    const downloads = new Map<string, Promise<RemoteMarkdownImageReference | undefined>>()
    return this.projectNode(value, sessionId, signal, downloads, { remaining: MAX_IMAGES_PER_MESSAGE })
  }

  resolve(sessionId: string, path: string): { hostPath: string; bytes: number } | undefined {
    return this.references.get(key(sessionId, path))
  }

  clear(): void {
    this.references.clear()
  }

  private async projectNode(
    value: unknown,
    sessionId: string,
    signal: AbortSignal,
    downloads: Map<string, Promise<RemoteMarkdownImageReference | undefined>>,
    budget: { remaining: number },
  ): Promise<unknown> {
    if (typeof value === 'string') {
      signal.throwIfAborted()
      return this.rewriteMarkdown(value, sessionId, signal, downloads, budget)
    }
    if (Array.isArray(value)) {
      let changed = false
      const next = []
      for (const item of value) {
        const projected = await this.projectNode(item, sessionId, signal, downloads, budget)
        changed ||= projected !== item
        next.push(projected)
      }
      return changed ? next : value
    }
    const input = record(value)
    if (input === undefined) return value
    const event = record(input.event)
    if (event !== undefined && typeof event.type === 'string' && PROJECTED_EVENT_TYPES.has(event.type)
      && record(event.data) !== undefined) {
      const data = await this.projectNode(event.data, sessionId, signal, downloads, budget)
      return data === event.data ? value : { ...input, event: { ...event, data } }
    }
    if (typeof input.type === 'string' && PROJECTED_EVENT_TYPES.has(input.type) && record(input.data) !== undefined) {
      const data = await this.projectNode(input.data, sessionId, signal, downloads, budget)
      return data === input.data ? value : { ...input, data }
    }
    let changed = false
    const next: Record<string, unknown> = {}
    for (const [name, item] of Object.entries(input)) {
      const projected = await this.projectNode(item, sessionId, signal, downloads, budget)
      changed ||= projected !== item
      next[name] = projected
    }
    return changed ? next : value
  }

  private async rewriteMarkdown(
    text: string,
    sessionId: string,
    signal: AbortSignal,
    downloads: Map<string, Promise<RemoteMarkdownImageReference | undefined>>,
    budget: { remaining: number },
  ): Promise<string> {
    if (!text.includes('https://') || budget.remaining === 0) return text
    const lines = text.split('\n')
    let fenced = false
    let changed = false
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!
      if (/^\s*(?:```|~~~)/u.test(line)) {
        fenced = !fenced
        continue
      }
      if (fenced) continue
      const segments = line.split(/(`+[^`]*`+)/gu)
      for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 2) {
        const segment = segments[segmentIndex]!
        const matches = [...segment.matchAll(MARKDOWN_IMAGE)]
        if (matches.length === 0) continue
        let cursor = 0
        let rewritten = ''
        for (const match of matches) {
          const source = match[2]!
          if (budget.remaining <= 0) break
          budget.remaining -= 1
          const reference = await this.download(sessionId, source, signal, downloads)
          if (reference === undefined) continue
          const indexAt = match.index ?? 0
          rewritten += segment.slice(cursor, indexAt)
          rewritten += `![${match[1] ?? ''}](${reference.path}${match[3] ?? ''})`
          cursor = indexAt + match[0].length
          changed = true
        }
        if (rewritten !== '') segments[segmentIndex] = rewritten + segment.slice(cursor)
      }
      if (segments.some((segment, segmentIndex) => segmentIndex % 2 === 0 && segment !== line)) {
        lines[index] = segments.join('')
      }
    }
    return changed ? lines.join('\n') : text
  }

  private download(
    sessionId: string,
    source: string,
    signal: AbortSignal,
    downloads: Map<string, Promise<RemoteMarkdownImageReference | undefined>>,
  ): Promise<RemoteMarkdownImageReference | undefined> {
    const pending = downloads.get(source)
    if (pending !== undefined) return pending
    const next = this.fetchAndStore(source, signal).then(reference => {
      if (reference !== undefined) {
        this.references.set(key(sessionId, reference.path), reference)
        if (this.references.size > MAX_REFERENCES) this.references.delete(this.references.keys().next().value!)
      }
      return reference
    }).catch(error => {
      if (signal.aborted) throw error
      return undefined
    })
    downloads.set(source, next)
    return next
  }

  private async fetchAndStore(source: string, signal: AbortSignal): Promise<RemoteMarkdownImageReference | undefined> {
    const fetched = await this.fetcher(source, signal)
    signal.throwIfAborted()
    if (fetched.bytes.byteLength > MAX_IMAGE_BYTES) throw new Error('Remote image exceeds the byte limit')
    if (sniffRemoteImageMediaType(fetched.bytes) !== fetched.mediaType) throw new Error('Remote image media type is invalid')
    const digest = createHash('sha256').update(fetched.bytes).digest('hex')
    const name = `${digest}.${extension(fetched.mediaType)}`
    const path = `${REMOTE_MESSAGE_IMAGE_PREFIX}${digest}/${name}`
    const hostPath = await this.writeCache(digest, name, fetched.bytes)
    return { path, hostPath, bytes: fetched.bytes.byteLength, mediaType: fetched.mediaType }
  }

  private async writeCache(digest: string, name: string, bytes: Uint8Array): Promise<string> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const rootInfo = await lstat(this.root)
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error('Remote image cache is unavailable')
    const hostPath = join(this.root, name)
    try {
      const existing = await lstat(hostPath)
      if (existing.isSymbolicLink()) throw new Error('Remote image cache entry is unsafe')
      if (existing.isFile() && existing.size === bytes.byteLength) {
        const cachedDigest = createHash('sha256').update(await readFile(hostPath)).digest('hex')
        if (cachedDigest === digest) {
          await this.pruneCache()
          return hostPath
        }
      }
      await rm(hostPath, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const temporary = join(this.root, `.${digest}.${process.pid}.${Date.now()}.tmp`)
    await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' })
    try {
      await rename(temporary, hostPath)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
    await this.pruneCache()
    return hostPath
  }

  private async pruneCache(): Promise<void> {
    try {
      const cutoff = Date.now() - CACHE_MAX_AGE_MS
      const files: { path: string; bytes: number; modified: number }[] = []
      for (const entry of await readdir(this.root, { withFileTypes: true })) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue
        const path = join(this.root, entry.name)
        const info = await stat(path)
        if (info.mtimeMs < cutoff) {
          await rm(path, { force: true })
          continue
        }
        files.push({ path, bytes: info.size, modified: info.mtimeMs })
      }
      files.sort((a, b) => a.modified - b.modified)
      let bytes = files.reduce((sum, file) => sum + file.bytes, 0)
      let count = files.length
      for (const file of files) {
        if (bytes <= MAX_CACHE_BYTES && count <= MAX_CACHE_FILES) break
        await rm(file.path, { force: true })
        bytes -= file.bytes
        count -= 1
      }
    } catch {
      // Cache pruning is best effort and must never fail an image projection.
    }
  }
}
