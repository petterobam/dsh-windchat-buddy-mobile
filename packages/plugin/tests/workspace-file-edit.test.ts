import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { WorkspaceFileEditHost } from '../src/workspace-file-edit.js'

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

it('writes only regular files inside the selected Workspace with version fencing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-share-edit-'))
  const outside = await mkdtemp(join(tmpdir(), 'dsh-share-outside-'))
  await writeFile(join(root, 'note.txt'), 'before')
  await writeFile(join(outside, 'secret.txt'), 'secret')
  await symlink(join(outside, 'secret.txt'), join(root, 'file-link'))
  await symlink(outside, join(root, 'dir-link'))
  await writeFile(join(root, 'hard-source.txt'), 'hard')
  await link(join(root, 'hard-source.txt'), join(root, 'hard-link.txt'))
  const host = new WorkspaceFileEditHost(workspaceId => workspaceId === 'workspace-1' ? root : undefined)

  const written = await host.apply({
    workspaceId: 'workspace-1', path: 'note.txt', content: 'after', expectedVersion: digest('before'),
  }, 'workspace-1')
  expect(written).toMatchObject({ path: 'note.txt', bytes: 5, version: digest('after') })
  expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('after')

  await expect(host.apply({
    workspaceId: 'workspace-1', path: 'note.txt', content: 'stale', expectedVersion: digest('before'),
  }, 'workspace-1')).rejects.toMatchObject({ code: 'WORKSPACE_FILE_CONFLICT' })
  await expect(host.apply({
    workspaceId: 'workspace-1', path: '../secret.txt', content: 'x', expectedVersion: 'absent',
  }, 'workspace-1')).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
  for (const path of ['file-link', 'dir-link/secret.txt', 'hard-link.txt']) {
    await expect(host.apply({
      workspaceId: 'workspace-1', path, content: 'x', expectedVersion: path === 'hard-link.txt' ? digest('hard') : 'absent',
    }, 'workspace-1')).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
  }
  await expect(host.apply({
    workspaceId: 'workspace-2', path: 'note.txt', content: 'x', expectedVersion: digest('after'),
  }, 'workspace-1')).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })

  const created = await host.apply({
    workspaceId: 'workspace-1', path: 'created.txt', content: 'new', expectedVersion: 'absent',
  }, 'workspace-1')
  expect(created).toMatchObject({ path: 'created.txt', bytes: 3, version: digest('new') })
  expect(await readFile(join(root, 'created.txt'), 'utf8')).toBe('new')
})
