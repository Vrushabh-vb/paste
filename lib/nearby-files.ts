/// <reference lib="dom.asynciterable" />

import { CLOUD_FILE_LIMITS, MAX_FILENAME_LENGTH, MAX_FILES, MB, type FileLimits } from '@/lib/config'

export const DISK_CHANNEL = 'files-disk'
export const DISK_BATCH_BYTES = 2 * MB
export const DISK_CHUNK_BYTES = 64 * 1024
const TEMP_LIFETIME_MS = 24 * 60 * 60_000

export type NearbyFile = { name: string; size: number }
export type ReceivedFile = NearbyFile & { open: () => Promise<Blob> }
export type ReceivedFiles = { files: ReceivedFile[]; release?: (downloadStarted: boolean) => void }

export function nearbyFileName(name: string) {
  return Array.from(name.replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim()).slice(0, MAX_FILENAME_LENGTH).join('') || 'file'
}

export function readNearbyManifest(message: string, limits: FileLimits, expected?: { count: number; bytes: number }): NearbyFile[] {
  const entries: unknown = JSON.parse(message)
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_FILES) throw new Error('Invalid nearby file list.')
  let total = 0
  const files: NearbyFile[] = []
  for (const file of entries) {
    if (typeof file?.name !== 'string' || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > limits.file) {
      throw new Error('One or more nearby files exceed the file size limit.')
    }
    total += file.size
    files.push({ name: nearbyFileName(file.name), size: file.size })
  }
  if (total > limits.total) throw new Error('The nearby files exceed the transfer limit.')
  if (expected && (files.length !== expected.count || total !== expected.bytes)) {
    throw new Error("The file count or size changed after you accepted the transfer.")
  }
  return files
}

export function needsDisk(files: NearbyFile[]) {
  return files.some(file => file.size > CLOUD_FILE_LIMITS.file) ||
    files.reduce((sum, file) => sum + file.size, 0) > CLOUD_FILE_LIMITS.total
}

export async function createNearbyStorage(total: number) {
  const unsupported = 'This receiving browser can receive up to 100 MB per file and 500 MB total. Open PlainText in a current browser over HTTPS for larger transfers.'
  if (!navigator.storage?.getDirectory || typeof globalThis.FileSystemFileHandle?.prototype.createWritable !== 'function') {
    throw new Error(unsupported)
  }

  const estimate = await navigator.storage.estimate().catch(() => null)
  if (estimate?.quota !== undefined && estimate.quota - (estimate.usage ?? 0) < total) {
    throw new Error('The receiving browser has too little storage space for these files.')
  }

  const root = await navigator.storage.getDirectory().catch(() => { throw new Error(unsupported) })
  const parent = await root.getDirectoryHandle('plaintext-nearby', { create: true })
  const now = Date.now()
  for await (const [name] of parent.entries()) {
    const createdAt = Number(name.split('-')[0])
    if (createdAt > 0 && now - createdAt > TEMP_LIFETIME_MS) {
      await parent.removeEntry(name, { recursive: true }).catch(() => undefined)
    }
  }
  const name = `${now}-${crypto.randomUUID()}`
  const directory = await parent.getDirectoryHandle(name, { create: true })
  const remove = () => parent.removeEntry(name, { recursive: true }).catch(() => undefined)
  return {
    directory,
    release(downloadStarted: boolean) {
      // A browser download can still be reading its disk-backed blob after Done.
      if (downloadStarted) setTimeout(remove, 60 * 60_000)
      else void remove()
    },
  }
}
