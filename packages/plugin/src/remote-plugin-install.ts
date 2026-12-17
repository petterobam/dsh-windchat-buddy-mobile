/**
 * Host-side installer for a Chat plugin ZIP chosen on the phone.
 *
 * The phone cannot hand the Remote Host a local `file:` path. This module
 * performs the bounded download, checksum and ZIP extraction on the Host,
 * then delegates the resulting directory to DSH's official plugin manager.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { unzipSync } from 'fflate'
import type { LocalTypertGateway, TypertRpcResult } from './typert-gateway-contract.js'

export const REMOTE_PLUGIN_INSTALL_ENDPOINT = 'remotePlugins/install'
export const REMOTE_PLUGIN_ARCHIVE_MAX_BYTES = 32 * 1024 * 1024
export const REMOTE_PLUGIN_UNPACKED_MAX_BYTES = 128 * 1024 * 1024
export const REMOTE_PLUGIN_MAX_FILES = 2_000
export const REMOTE_PLUGIN_NAME = 'dsh-windchat-buddy-mobile'

const DEFAULT_ARCHIVE_HOSTS = new Set(['aigc-oss.huacemedia.com'])
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
const SHA256 = /^[a-f0-9]{64}$/iu

export interface RemotePluginInstallRequest {
  readonly archiveUrl: string
  readonly checksumSha256: string
  readonly name: string
  readonly version: string
  readonly requestId?: string
  readonly replaceInstalled?: boolean
}

export interface RemotePluginInstallOptions {
  readonly gateway: LocalTypertGateway
  readonly fetchImpl?: typeof fetch
  readonly dshHome?: string
  readonly allowedArchiveHosts?: ReadonlySet<string>
  readonly signal?: AbortSignal
}

function fail(message: string): never {
  throw new Error(`remote plugin install: ${message}`)
}

function safeRelativePath(name: string): string {
  const normalized = name.replaceAll('\\', '/')
  if (normalized === '' || normalized.startsWith('/') || isAbsolute(normalized)) fail('archive contains an absolute path')
  const parts = normalized.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) fail('archive contains a path escape')
  return parts.join('/')
}

function parseRequest(value: unknown): RemotePluginInstallRequest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('request must be an object')
  const map = value as Record<string, unknown>
  const archiveUrl = typeof map.archiveUrl === 'string' ? map.archiveUrl.trim() : ''
  const checksumSha256 = typeof map.checksumSha256 === 'string' ? map.checksumSha256.trim().toLowerCase() : ''
  const name = typeof map.name === 'string' ? map.name.trim() : ''
  const version = typeof map.version === 'string' ? map.version.trim() : ''
  const requestId = typeof map.requestId === 'string' && map.requestId.length > 0 ? map.requestId : undefined
  if (!PACKAGE_NAME.test(name)) fail('invalid package name')
  if (!VERSION.test(version)) fail('invalid package version')
  if (name === REMOTE_PLUGIN_NAME) fail('the Remote plugin cannot replace itself')
  if (!SHA256.test(checksumSha256) || checksumSha256.length !== 64) fail('invalid checksum')
  if (requestId !== undefined && (requestId.length > 128 || /[\u0000-\u001f\u007f]/u.test(requestId))) fail('invalid request id')
  return {
    archiveUrl,
    checksumSha256,
    name,
    version,
    requestId,
    replaceInstalled: map.replaceInstalled === true,
  }
}

function archiveUrl(value: string, allowedHosts: ReadonlySet<string>): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    fail('invalid archive URL')
  }
  if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname.toLowerCase())) {
    fail('archive URL is not an allowed HTTPS host')
  }
  if (!url.pathname.startsWith('/upload/wind-chat/plugins/')) fail('archive URL is outside the plugin catalog')
  return url
}

async function readBounded(response: Response): Promise<Uint8Array> {
  if (response.status !== 200) fail(`archive download returned HTTP ${response.status}`)
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > REMOTE_PLUGIN_ARCHIVE_MAX_BYTES) fail('archive is larger than 32 MiB')
  const chunks: Uint8Array[] = []
  let total = 0
  if (response.body === null) fail('archive response has no body')
  const reader = response.body.getReader()
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      const bytes = next.value
      total += bytes.byteLength
      if (total > REMOTE_PLUGIN_ARCHIVE_MAX_BYTES) fail('archive is larger than 32 MiB')
      chunks.push(bytes)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function extract(zip: Uint8Array): Map<string, Uint8Array> {
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(zip)
  } catch {
    fail('archive is not a readable ZIP')
  }
  const files = new Map<string, Uint8Array>()
  let unpacked = 0
  for (const [rawName, bytes] of Object.entries(entries)) {
    const name = safeRelativePath(rawName)
    if (name.endsWith('/')) continue
    if (files.has(name)) fail('archive contains duplicate paths')
    unpacked += bytes.byteLength
    if (unpacked > REMOTE_PLUGIN_UNPACKED_MAX_BYTES) fail('archive expands beyond 128 MiB')
    if (files.size >= REMOTE_PLUGIN_MAX_FILES) fail('archive contains more than 2000 files')
    files.set(name, bytes)
  }
  return files
}

function readManifest(files: Map<string, Uint8Array>): { name: string; version: string } {
  const bytes = files.get('package.json')
  if (bytes === undefined) fail('archive has no root package.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    fail('archive package.json is invalid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) fail('archive package.json must be an object')
  const map = parsed as Record<string, unknown>
  const name = typeof map.name === 'string' ? map.name : ''
  const version = typeof map.version === 'string' ? map.version : ''
  if (!PACKAGE_NAME.test(name) || !VERSION.test(version)) fail('archive package identity is invalid')
  return { name, version }
}

async function writeExtracted(root: string, files: Map<string, Uint8Array>): Promise<void> {
  for (const [name, bytes] of files) {
    const target = resolve(root, name)
    const rel = relative(root, target)
    if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) fail('archive path escapes extraction root')
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes, { mode: 0o644 })
  }
}

async function install(
  request: RemotePluginInstallRequest,
  options: RemotePluginInstallOptions,
): Promise<unknown> {
  const allowedHosts = options.allowedArchiveHosts ?? DEFAULT_ARCHIVE_HOSTS
  const url = archiveUrl(request.archiveUrl, allowedHosts)
  const fetchImpl = options.fetchImpl ?? fetch
  const signal = options.signal === undefined
    ? AbortSignal.timeout(60_000)
    : AbortSignal.any([options.signal, AbortSignal.timeout(60_000)])
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: { accept: 'application/zip, application/octet-stream' },
    })
  } catch (error) {
    fail(`archive download failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const zip = await readBounded(response)
  const actual = createHash('sha256').update(zip).digest('hex')
  if (actual !== request.checksumSha256) fail('archive checksum does not match the catalog')
  const files = extract(zip)
  const manifest = readManifest(files)
  if (manifest.name !== request.name || manifest.version !== request.version) {
    fail(`archive identity ${manifest.name}@${manifest.version} does not match ${request.name}@${request.version}`)
  }

  const dshHome = options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const parent = join(dshHome, 'mobile-plugin-imports')
  await mkdir(parent, { recursive: true })
  const cachePrefix = `${manifest.name.replaceAll('/', '__')}-`
  const cacheName = `${cachePrefix}${actual.slice(0, 20)}`
  const finalDir = join(parent, cacheName)
  let extracted = false
  try {
    await readFile(join(finalDir, 'package.json'))
  } catch {
    const staging = await mkdtemp(join(parent, '.staging-'))
    try {
      await writeExtracted(staging, files)
      try {
        await rename(staging, finalDir)
      } catch (error) {
        // Another concurrent install may have published the same immutable
        // archive. Reuse it only when its manifest is complete.
        await readFile(join(finalDir, 'package.json')).catch(() => { throw error })
      }
      extracted = true
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {})
    }
  }

  const installSignal = options.signal === undefined
    ? AbortSignal.timeout(30 * 60_000)
    : AbortSignal.any([options.signal, AbortSignal.timeout(30 * 60_000)])
  if (request.replaceInstalled) {
    const listed = await options.gateway.dispatch('pluginManager/listBundles', { args: {} }, installSignal)
    if (!listed.ok || !Array.isArray(listed.value)) return listed
    const current = listed.value.find(row => row !== null && typeof row === 'object' && row.name === request.name)
    if (current !== undefined) {
      const removed = await options.gateway.dispatch('pluginManager/removeBundle', { args: { name: request.name } }, installSignal)
      if (!removed.ok) return removed
      const application = removed.value !== null && typeof removed.value === 'object'
        ? (removed.value as Record<string, unknown>).application
        : undefined
      if (application !== 'applied' && application !== 'restart-required' && application !== 'overridden') return removed
    }
  }

  const result = await options.gateway.dispatch(
    'pluginManager/installBundle',
    {
      args: {
        spec: `file:${finalDir}`,
        options: {
          enabled: true,
          saveExact: true,
          ...request.requestId === undefined ? {} : { requestId: request.requestId },
        },
      },
    },
    installSignal,
  )
  if (result.ok && extracted) {
    // The plugin manager records this directory as a file dependency. It must
    // stay in place; only stale directories from other archives are removed.
    const entries = await readdir(parent, { withFileTypes: true }).catch(() => [])
    await Promise.all(entries
      .filter(entry =>
        entry.isDirectory() &&
        entry.name.startsWith(cachePrefix) &&
        entry.name !== cacheName &&
        !entry.name.startsWith('.staging-'))
      .map(entry => rm(join(parent, entry.name), { recursive: true, force: true }).catch(() => {})))
  }
  return result
}

/** Install one catalog ZIP on the Remote Host and return the manager's result value. */
export async function installRemotePlugin(
  payload: unknown,
  options: RemotePluginInstallOptions,
): Promise<unknown> {
  const request = parseRequest(payload)
  const result = await install(request, options)
  if (result !== null && typeof result === 'object' && 'ok' in result) {
    const typed = result as TypertRpcResult
    if (!typed.ok) throw new Error(`plugin manager rejected install: ${typed.error.message}`)
    return typed.value
  }
  return result
}
