#!/usr/bin/env node
/**
 * Build the marketplace ZIP for this DSH plugin.
 *
 * The Desktop updater intentionally accepts regular file entries only. A ZIP
 * produced with `zip -r` also contains directory entries such as `locale/`,
 * which `safeArchiveEntry()` rejects as an unsafe empty path segment. This
 * writer therefore emits files only and validates the archive inputs before
 * writing the final artifact.
 *
 * Usage:
 *   node scripts/package-dsh-plugin.mjs [--output dist/custom.zip]
 */

import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

function fail(message) {
  throw new Error(`package-dsh-plugin: ${message}`)
}

function parseArguments(argv) {
  let output
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--output') {
      const value = argv[++index]
      if (value === undefined || value.startsWith('--')) fail('--output requires a path')
      output = resolve(value)
    } else if (argument === '--help' || argument === '-h') {
      console.log('Usage: node scripts/package-dsh-plugin.mjs [--output <zip>]')
      process.exit(0)
    } else {
      fail(`unknown argument: ${argument}`)
    }
  }
  return {
    output: output ?? join(ROOT, 'dist', `${MANIFEST.name}-${MANIFEST.version}.zip`),
  }
}

function archiveName(path) {
  return relative(ROOT, path).split(sep).join('/')
}

function assertSafeName(name) {
  if (name === '' || name.endsWith('/') || name.startsWith('/')
    || /^[A-Za-z]:/u.test(name) || name.includes('\0')
    || name.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    fail(`unsafe archive entry: ${name}`)
  }
}

function isSymlink(path) {
  return lstatSync(path).isSymbolicLink()
}

const selected = new Map()

function addFile(path) {
  if (isSymlink(path)) fail(`refusing to package symlink: ${archiveName(path)}`)
  if (!statSync(path).isFile()) fail(`not a regular file: ${archiveName(path)}`)
  const name = archiveName(path)
  assertSafeName(name)
  selected.set(name, path)
}

function addPath(path) {
  const absolute = resolve(ROOT, path)
  if (absolute !== ROOT && !absolute.startsWith(`${ROOT}${sep}`)) {
    fail(`path escapes the repository: ${path}`)
  }
  let stats
  try {
    stats = lstatSync(absolute)
  } catch {
    fail(`missing package input: ${path}`)
  }
  if (stats.isSymbolicLink()) fail(`refusing to package symlink: ${path}`)
  if (stats.isDirectory()) {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const child = join(absolute, entry.name)
      if (entry.isSymbolicLink()) fail(`refusing to package symlink: ${archiveName(child)}`)
      if (entry.isDirectory()) addPath(child)
      else if (entry.isFile()) addFile(child)
      else fail(`unsupported filesystem entry: ${archiveName(child)}`)
    }
    return
  }
  if (stats.isFile()) addFile(absolute)
  else fail(`unsupported package input: ${path}`)
}

for (const entry of MANIFEST.files ?? []) {
  if (entry.includes('*') || entry.includes('?') || entry.includes('[')) {
    fail(`glob entries are not supported by this packager: ${entry}`)
  }
  addPath(entry)
}

// npm normally includes these root metadata files even when they are not
// repeated in `files`; the marketplace archive has historically done the same.
for (const name of ['package.json', ...readdirSync(ROOT)]) {
  if (name === 'package.json' || /^(?:README(?:\..+)?|LICENSE(?:\..+)?)$/iu.test(name)) {
    addPath(name)
  }
}

const entries = [...selected.entries()]
  .map(([name, path]) => ({ name, path }))
  .sort((left, right) => left.name.localeCompare(right.name))

const packageEntry = entries.find(entry => entry.name === 'package.json')
if (packageEntry === undefined) fail('package.json is missing from the archive')
const archivedManifest = JSON.parse(readFileSync(packageEntry.path, 'utf8'))
if (archivedManifest.name !== MANIFEST.name || archivedManifest.version !== MANIFEST.version) {
  fail('root package.json identity does not match the current manifest')
}
const archivedPluginManifest = JSON.parse(readFileSync(join(ROOT, 'dsh-plugin.json'), 'utf8'))
if (archivedPluginManifest.name !== MANIFEST.name || archivedPluginManifest.version !== MANIFEST.version) {
  fail('root dsh-plugin.json identity does not match package.json')
}
if (archivedManifest.dsh?.bundle?.patch === undefined) {
  fail('root package.json must declare dsh.bundle.patch')
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1)
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(buffer) {
  let value = 0xffffffff
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear())
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  return { dosDate, dosTime }
}

function writeZip(outputPath) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const input = readFileSync(entry.path)
    const compressed = deflateRawSync(input)
    const checksum = crc32(input)
    const { dosDate, dosTime } = dosDateTime(statSync(entry.path).mtime)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(compressed.byteLength, 18)
    local.writeUInt32LE(input.byteLength, 22)
    local.writeUInt16LE(name.byteLength, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, name, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(compressed.byteLength, 20)
    central.writeUInt32LE(input.byteLength, 24)
    central.writeUInt16LE(name.byteLength, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)
    offset += local.byteLength + name.byteLength + compressed.byteLength
  }

  const centralDirectory = Buffer.concat(centralParts)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralDirectory.byteLength, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  mkdirSync(dirname(outputPath), { recursive: true })
  const archive = Buffer.concat([...localParts, centralDirectory, end])
  writeFileSync(outputPath, archive, { mode: 0o644 })
  return archive
}

try {
  const options = parseArguments(process.argv.slice(2))
  const archive = writeZip(options.output)
  console.log(`Packaged ${MANIFEST.name}@${MANIFEST.version}: ${options.output}`)
  console.log(`Files: ${entries.length} (regular files only; no directory entries)`)
  console.log(`SHA-256: ${createHash('sha256').update(archive).digest('hex')}`)
  console.log(`Size: ${archive.byteLength} bytes`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
