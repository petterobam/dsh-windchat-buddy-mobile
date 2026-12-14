import { createHash, randomUUID } from 'node:crypto'
import { chmod, link, lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { z } from 'zod'
import { RpcError } from './safe-error.js'

const MAX_EDIT_BYTES = 512 * 1024
const inputSchema = z.object({
  workspaceId: z.string().min(1).max(256),
  path: z.string().min(1).max(2048),
  content: z.string().max(MAX_EDIT_BYTES),
  expectedVersion: z.string().min(1).max(80),
}).strict()

export interface WorkspaceFileEditResult {
  workspaceId: string
  path: string
  bytes: number
  version: string
}

function versionOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Host-owned bounded text-file write for a Workspace selected by a share. */
export class WorkspaceFileEditHost {
  constructor(private readonly workspacePath: (workspaceId: string) => string | undefined) {}

  async apply(input: unknown, allowedWorkspaceId?: string): Promise<WorkspaceFileEditResult> {
    const parsed = inputSchema.parse(input)
    if (allowedWorkspaceId !== undefined && parsed.workspaceId !== allowedWorkspaceId) {
      throw new RpcError('WORKSPACE_PATH_DENIED', 'The Workspace is outside this share.')
    }
    if (Buffer.byteLength(parsed.content, 'utf8') > MAX_EDIT_BYTES) {
      throw new RpcError('FILE_TOO_LARGE', 'The edit exceeds the 512 KiB Host Share limit.')
    }
    if (isAbsolute(parsed.path) || parsed.path.includes('\0') || parsed.path.split(/[\\/]+/u).includes('..')) {
      throw new RpcError('WORKSPACE_PATH_DENIED', 'Only relative paths inside the shared Workspace are allowed.')
    }
    const workspaceRoot = this.workspacePath(parsed.workspaceId)
    if (workspaceRoot === undefined) throw new RpcError('WORKSPACE_NOT_FOUND', 'The shared Workspace is unavailable.')
    const root = await realpath(workspaceRoot)
    const target = resolve(root, parsed.path)
    if (!inside(root, target)) throw new RpcError('WORKSPACE_PATH_DENIED', 'The path escapes the shared Workspace.')
    const parent = await realpath(dirname(target)).catch(() => undefined)
    if (parent === undefined || !inside(root, parent)) {
      throw new RpcError('WORKSPACE_PATH_DENIED', 'The parent directory escapes the shared Workspace.')
    }
    const existing = await realpath(target).catch(() => undefined)
    if (existing !== undefined && !inside(root, existing)) {
      throw new RpcError('WORKSPACE_PATH_DENIED', 'The file resolves outside the shared Workspace.')
    }
    let current: Uint8Array | undefined
    try {
      const stat = await lstat(target)
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
        throw new RpcError('WORKSPACE_PATH_DENIED', 'Only regular files with one link can be edited.')
      }
      if (stat.size > MAX_EDIT_BYTES) throw new RpcError('FILE_TOO_LARGE', 'The file exceeds the Host Share edit limit.')
      current = await readFile(target)
    } catch (error) {
      if (error instanceof RpcError) throw error
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new RpcError('WORKSPACE_FILE_READ_FAILED', 'The file could not be read.')
    }
    const currentVersion = current === undefined ? 'absent' : versionOf(current)
    if (currentVersion !== parsed.expectedVersion) {
      throw new RpcError('WORKSPACE_FILE_CONFLICT', 'The file changed after it was read.', { currentVersion })
    }
    const bytes = Buffer.from(parsed.content, 'utf8')
    const temp = resolve(parent, `.dsh-share-edit-${randomUUID()}.tmp`)
    try {
      await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
      await chmod(temp, 0o600)
      if (current === undefined) {
        await link(temp, target)
        await rm(temp, { force: true })
      } else {
        const latest = await readFile(target).catch(() => undefined)
        if (latest === undefined || versionOf(latest) !== currentVersion) {
          throw new RpcError('WORKSPACE_FILE_CONFLICT', 'The file changed during the edit.')
        }
        await rename(temp, target)
      }
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      if (error instanceof RpcError) throw error
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new RpcError('WORKSPACE_FILE_CONFLICT', 'The file changed during the edit.')
      }
      throw new RpcError('WORKSPACE_FILE_WRITE_FAILED', 'The file could not be written.')
    }
    return { workspaceId: parsed.workspaceId, path: relative(root, target), bytes: bytes.byteLength, version: versionOf(bytes) }
  }
}
