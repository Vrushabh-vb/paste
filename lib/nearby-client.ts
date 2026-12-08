import { waitForNearbySignal, withNearbyChannel, type NearbyRoute, type NearbySession } from './nearby-connection'
import { CLOUD_FILE_LIMITS, NEARBY_FILE_LIMITS } from '@/lib/config'
import {
  createNearbyStorage,
  DISK_BATCH_BYTES,
  DISK_CHANNEL,
  DISK_CHUNK_BYTES,
  nearbyFileName,
  needsDisk,
  readNearbyManifest,
  type NearbyFile,
  type ReceivedFiles,
} from '@/lib/nearby-files'

export { startNearbySession, joinNearbySession, endNearbySession, supportsNearby, waitForNearbySignal } from './nearby-connection'
export type { NearbySession, JoinedNearbySession } from './nearby-connection'

const chunkBytes = 16 * 1024
const bufferLimit = 1024 * 1024
const stalled = 'The nearby transfer stopped. Keep both pages open and try again.'

function waitForEvent(
  target: EventTarget,
  eventName: string,
  signal: AbortSignal,
  timeoutMs: number,
  timedOut: string,
): Promise<Event> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error(timedOut)), timeoutMs)
    function cleanup() {
      clearTimeout(timer)
      target.removeEventListener(eventName, onEvent)
      target.removeEventListener('close', onClose)
      target.removeEventListener('error', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    function onEvent(event: Event) {
      cleanup()
      resolve(event)
    }
    function fail(error: unknown) {
      cleanup()
      reject(error)
    }
    const onClose = () => fail(new Error(stalled))
    const onAbort = () => fail(signal.reason)
    target.addEventListener(eventName, onEvent, { once: true })
    target.addEventListener('close', onClose, { once: true })
    target.addEventListener('error', onClose, { once: true })
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function checkReceipt(channel: RTCDataChannel, expected: string, signal: AbortSignal) {
  const receipt = await waitForEvent(channel, 'message', signal, 40_000, stalled) as MessageEvent
  if (typeof receipt.data === 'string' && receipt.data.startsWith('error:')) {
    throw new Error(receipt.data.slice(6, 256))
  }
  if (receipt.data !== expected) throw new Error('The receiver could not confirm the transfer.')
}

export async function sendNearbyFiles(
  session: NearbySession, files: File[], signal: AbortSignal, onProgress: (pct: number) => void,
  onRoute?: (route: NearbyRoute) => void,
) {
  const manifest = files.map(file => ({ name: nearbyFileName(file.name), size: file.size }))
  const disk = needsDisk(manifest)
  const label = disk ? DISK_CHANNEL : 'files'
  return withNearbyChannel(session, { label }, signal, async (channel, peer) => {
    const total = manifest.reduce((sum, file) => sum + file.size, 0)
    const preferredChunk = disk ? DISK_CHUNK_BYTES : chunkBytes
    const chunkSize = Math.min(peer.sctp?.maxMessageSize || preferredChunk, preferredChunk)
    channel.bufferedAmountLowThreshold = bufferLimit / 4
    channel.send(JSON.stringify(manifest))
    if (disk) await checkReceipt(channel, 'ready', signal)

    let sent = 0
    let progress = 0
    onProgress(0)
    for (const file of files) {
      for (let offset = 0; offset < file.size; ) {
        const end = disk ? Math.min(file.size, offset + DISK_BATCH_BYTES) : file.size
        while (offset < end) {
          signal.throwIfAborted()
          if (channel.readyState !== 'open') throw new Error(stalled)
          if (channel.bufferedAmount > bufferLimit) {
            await waitForEvent(channel, 'bufferedamountlow', signal, 40_000, stalled)
          }
          const part = await file.slice(offset, Math.min(end, offset + chunkSize)).arrayBuffer()
          channel.send(part)
          sent += part.byteLength
          offset += part.byteLength
          const next = Math.min(99, Math.floor(100 * sent / total))
          if (next !== progress) onProgress(progress = next)
        }
        if (disk) {
          channel.send('flush')
          await checkReceipt(channel, 'written', signal)
        }
      }
    }
    channel.send('complete')
    await checkReceipt(channel, 'received', signal)
  }, onRoute)
}

function collectFiles(channel: RTCDataChannel, signal: AbortSignal, onProgress: (pct: number) => void, expected: NearbySession['expected']): Promise<ReceivedFiles> {
  channel.binaryType = 'arraybuffer'
  return new Promise((resolve, reject) => {
    let manifest: NearbyFile[] | null = null
    let parts: ArrayBuffer[] = []
    let received = 0
    let fileBytes = 0
    let total = 0
    let progress = 0
    let lastMessage = performance.now()
    const files: File[] = []
    const timer = setInterval(() => {
      if (performance.now() - lastMessage > 40_000) fail(new Error(stalled))
    }, 2000)
    function cleanup() {
      clearInterval(timer)
      signal.removeEventListener('abort', abort)
      channel.removeEventListener('close', disconnected)
      channel.removeEventListener('error', disconnected)
      channel.removeEventListener('message', receive)
    }
    function fail(error: unknown) {
      cleanup()
      reject(error)
    }
    const abort = () => fail(signal.reason)
    const disconnected = () => fail(new Error(stalled))
    function receive({ data }: MessageEvent) {
      lastMessage = performance.now()
      try {
        if (!manifest && typeof data === 'string' && data.length <= 16_384) {
          manifest = readNearbyManifest(data, CLOUD_FILE_LIMITS, expected)
          total = manifest.reduce((sum, file) => sum + file.size, 0)
          onProgress(0)
          return
        }
        if (data === 'complete' && manifest && files.length === manifest.length) {
          channel.send('received')
          cleanup()
          resolve({ files: files.map(file => ({ name: file.name, size: file.size, open: async () => file })) })
          return
        }
        const file = manifest?.[files.length]
        if (!file || !(data instanceof ArrayBuffer) || data.byteLength === 0 ||
          data.byteLength > chunkBytes || fileBytes + data.byteLength > file.size) {
          throw new Error('The sender sent an unexpected file chunk.')
        }
        parts.push(data)
        fileBytes += data.byteLength
        received += data.byteLength
        if (fileBytes === file.size) {
          files.push(new File(parts, file.name, { type: 'application/octet-stream' }))
          parts = []
          fileBytes = 0
        }
        const next = Math.min(99, Math.floor(100 * received / total))
        if (next !== progress) onProgress(progress = next)
      } catch (error) {
        fail(error)
      }
    }
    signal.addEventListener('abort', abort, { once: true })
    channel.addEventListener('close', disconnected, { once: true })
    channel.addEventListener('error', disconnected, { once: true })
    channel.addEventListener('message', receive)
    if (signal.aborted) abort()
  })
}

function collectDiskFiles(channel: RTCDataChannel, signal: AbortSignal, onProgress: (pct: number) => void, expected: NearbySession['expected']): Promise<ReceivedFiles> {
  channel.binaryType = 'arraybuffer'
  return new Promise((resolve, reject) => {
    let manifest: NearbyFile[] | undefined
    let storage: Awaited<ReturnType<typeof createNearbyStorage>> | undefined
    let writer: FileSystemWritableFileStream | undefined
    let handle: FileSystemFileHandle | undefined
    let pending = Promise.resolve()
    let writing = false
    let finished = false
    let parts: ArrayBuffer[] = []
    let buffered = 0
    let written = 0
    let fileWritten = 0
    let total = 0
    let progress = 0
    let lastMessage = performance.now()
    const files: ReceivedFiles['files'] = []
    const timer = setInterval(() => {
      if (performance.now() - lastMessage > 40_000) fail(new Error(stalled))
    }, 2000)

    function detach() {
      finished = true
      clearInterval(timer)
      signal.removeEventListener('abort', abort)
      channel.removeEventListener('close', disconnected)
      channel.removeEventListener('error', disconnected)
      channel.removeEventListener('message', receive)
    }

    function fail(error: unknown) {
      if (finished) return
      detach()
      parts = []
      if (channel.readyState === 'open' && !signal.aborted && error instanceof Error) {
        try { channel.send(`error:${error.message.slice(0, 250)}`) } catch { /* connection closed */ }
      }
      void pending.catch(() => undefined).then(async () => {
        await writer?.abort().catch(() => undefined)
        storage?.release(false)
      })
      reject(error)
    }

    const abort = () => fail(signal.reason)
    const disconnected = () => fail(new Error(stalled))

    async function processControl(message: string) {
      if (!manifest && message.length <= 16_384) {
        manifest = readNearbyManifest(message, NEARBY_FILE_LIMITS, expected)
        total = manifest.reduce((sum, file) => sum + file.size, 0)
        storage = await createNearbyStorage(total)
        if (finished) return
        channel.send('ready')
        onProgress(0)
        return
      }
      if (message === 'complete' && storage && manifest && files.length === manifest.length && buffered === 0) {
        channel.send('received')
        detach()
        resolve({ files, release: storage.release })
        return
      }
      const file = manifest?.[files.length]
      if (message !== 'flush' || !file || !storage || buffered === 0) {
        throw new Error('The sender sent unexpected transfer data.')
      }
      if (!writer) {
        handle = await storage.directory.getFileHandle(String(files.length), { create: true })
        writer = await handle.createWritable()
      }
      if (finished) return
      await writer.write(new Blob(parts))
      if (finished) return
      written += buffered
      fileWritten += buffered
      parts = []
      buffered = 0
      if (fileWritten === file.size && handle) {
        await writer.close()
        if (finished) return
        const completeFile = handle
        files.push({ ...file, open: () => completeFile.getFile() })
        writer = undefined
        handle = undefined
        fileWritten = 0
      }
      const next = Math.min(99, Math.floor(100 * written / total))
      if (next !== progress) onProgress(progress = next)
      channel.send('written')
    }

    function receive({ data }: MessageEvent) {
      lastMessage = performance.now()
      if (writing) return fail(new Error('The sender did not wait for the receiver to write to disk.'))
      if (typeof data === 'string') {
        writing = true
        pending = processControl(data).then(() => { writing = false })
        void pending.catch(fail)
        return
      }
      const file = manifest?.[files.length]
      if (!storage || !file || !(data instanceof ArrayBuffer) || data.byteLength === 0 ||
        data.byteLength > DISK_CHUNK_BYTES || buffered + data.byteLength > DISK_BATCH_BYTES ||
        fileWritten + buffered + data.byteLength > file.size) {
        return fail(new Error('The sender sent an unexpected file chunk.'))
      }
      parts.push(data)
      buffered += data.byteLength
    }

    signal.addEventListener('abort', abort, { once: true })
    channel.addEventListener('close', disconnected, { once: true })
    channel.addEventListener('error', disconnected, { once: true })
    channel.addEventListener('message', receive)
    if (signal.aborted) abort()
  })
}

export async function receiveNearbyFiles(
  session: NearbySession, signal: AbortSignal, onConnecting: () => void, onProgress: (pct: number) => void,
  onRoute?: (route: NearbyRoute) => void,
) {
  const offer = await waitForNearbySignal(session, 'offer', signal)
  onConnecting()
  return withNearbyChannel(session, { offer: offer.offer }, signal, channel =>
    channel.label === DISK_CHANNEL
      ? collectDiskFiles(channel, signal, onProgress, session.expected)
      : collectFiles(channel, signal, onProgress, session.expected), onRoute)
}
