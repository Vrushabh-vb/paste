import { request } from '@/lib/client-api'
import { MAX_FILENAME_LENGTH, MAX_FILE_SIZE, MAX_FILES, MAX_TOTAL_FILES_SIZE } from '@/lib/config'

export type NearbySession = { pin: string; token: string; expiresInMs: number }
export type JoinedNearbySession = NearbySession & { comparison: string }
type Signals = { comparison?: string; offer?: string; answer?: string; closed?: boolean }
type FileInfo = { name: string; size: number }

const endpoint = '/api/nearby'
const chunkBytes = 16 * 1024
const bufferLimit = 1024 * 1024
const connectionTimeout = 20_000
const stalled = 'The nearby transfer stopped. Keep both devices on the same Wi-Fi and try again.'
const timedSignal = (signal?: AbortSignal) => signal
  ? AbortSignal.any([signal, AbortSignal.timeout(12_000)])
  : AbortSignal.timeout(12_000)

export function supportsNearby() {
  return typeof RTCPeerConnection === 'function' && typeof AbortSignal.any === 'function'
}

export function startNearbySession() {
  return request<NearbySession>(endpoint, { method: 'POST', signal: timedSignal() })
}

export function joinNearbySession(pin: string) {
  return request<JoinedNearbySession>(`${endpoint}/${pin}`, { method: 'POST', signal: timedSignal() })
}

function signalRequest<T>(session: NearbySession, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${session.token}`)
  return request<T>(`${endpoint}/${session.pin}`, { ...init, headers, signal: timedSignal(init.signal ?? undefined) })
}

export async function waitForNearbySignal(session: NearbySession, field: 'comparison' | 'offer' | 'answer', signal: AbortSignal) {
  while (true) {
    signal.throwIfAborted()
    const state = await signalRequest<Signals>(session, { signal })
    if (state.closed) throw new Error('The other device ended the nearby transfer.')
    const value = state[field]
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
}

export async function endNearbySession(session: NearbySession) {
  await signalRequest(session, { method: 'DELETE' }).catch(() => undefined)
}

async function sendSignal(session: NearbySession, sdp: string, signal: AbortSignal) {
  await signalRequest(session, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sdp }), signal,
  })
}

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

async function localSignal(peer: RTCPeerConnection, description: RTCSessionDescriptionInit, signal: AbortSignal) {
  await peer.setLocalDescription(description)
  while (peer.iceGatheringState !== 'complete') {
    await waitForEvent(peer, 'icegatheringstatechange', signal, 8000, 'This browser could not find a nearby network connection.')
  }
  const sdp = peer.localDescription?.sdp
  if (!sdp || !/^a=candidate:/m.test(sdp)) throw new Error('This browser could not find a nearby network connection.')
  return sdp
}

function newPeer(signal: AbortSignal) {
  signal.throwIfAborted()
  const peer = new RTCPeerConnection({ iceServers: [] })
  const close = () => {
    signal.removeEventListener('abort', close)
    peer.close()
  }
  signal.addEventListener('abort', close, { once: true })
  return { peer, close }
}

const fileName = (name: string) =>
  Array.from(name.replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim()).slice(0, MAX_FILENAME_LENGTH).join('') || 'file'

export async function sendNearbyFiles(
  session: NearbySession, files: File[], signal: AbortSignal, onProgress: (pct: number) => void,
) {
  const { peer, close } = newPeer(signal)
  try {
    const channel = peer.createDataChannel('files')
    await sendSignal(session, await localSignal(peer, await peer.createOffer(), signal), signal)
    const answer = await waitForNearbySignal(session, 'answer', signal)
    await peer.setRemoteDescription({ type: 'answer', sdp: answer })
    if (channel.readyState !== 'open') {
      await waitForEvent(channel, 'open', signal, connectionTimeout, 'A direct connection could not be opened. Check that both devices are on the same Wi-Fi.')
    }

    const manifest = files.map(file => ({ name: fileName(file.name), size: file.size }))
    const total = manifest.reduce((sum, file) => sum + file.size, 0)
    const messageSize = peer.sctp?.maxMessageSize || chunkBytes
    const chunkSize = Math.min(messageSize, chunkBytes)
    channel.bufferedAmountLowThreshold = bufferLimit / 4
    channel.send(JSON.stringify(manifest))
    let sent = 0
    let progress = 0
    onProgress(0)
    for (const file of files) {
      for (let offset = 0; offset < file.size; offset += chunkSize) {
        signal.throwIfAborted()
        if (channel.readyState !== 'open') throw new Error(stalled)
        if (channel.bufferedAmount > bufferLimit) {
          await waitForEvent(channel, 'bufferedamountlow', signal, 40_000, stalled)
        }
        const part = await file.slice(offset, offset + chunkSize).arrayBuffer()
        channel.send(part)
        sent += part.byteLength
        const next = Math.min(99, Math.floor(100 * sent / total))
        if (next !== progress) onProgress(progress = next)
      }
    }
    channel.send('complete')
    const receipt = await waitForEvent(channel, 'message', signal, 40_000, stalled) as MessageEvent
    if (receipt.data !== 'received') throw new Error('The receiver could not confirm the transfer.')
  } finally {
    close()
  }
}

function parseManifest(message: string): FileInfo[] {
  const entries: unknown = JSON.parse(message)
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_FILES) throw new Error('Invalid nearby file list.')
  let total = 0
  const files: FileInfo[] = []
  for (const file of entries) {
    if (typeof file?.name !== 'string' || !Number.isInteger(file.size) || file.size < 1 || file.size > MAX_FILE_SIZE) {
      throw new Error('Invalid nearby file details.')
    }
    total += file.size
    files.push({ name: fileName(file.name), size: file.size })
  }
  if (total > MAX_TOTAL_FILES_SIZE) throw new Error('The nearby files exceed the transfer limit.')
  return files
}

function collectFiles(channel: RTCDataChannel, signal: AbortSignal, onProgress: (pct: number) => void): Promise<File[]> {
  channel.binaryType = 'arraybuffer'
  return new Promise((resolve, reject) => {
    let manifest: FileInfo[] | null = null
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
          manifest = parseManifest(data)
          total = manifest.reduce((sum, file) => sum + file.size, 0)
          onProgress(0)
          return
        }
        if (data === 'complete' && manifest && files.length === manifest.length) {
          channel.send('received')
          cleanup()
          resolve(files)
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

export async function receiveNearbyFiles(
  session: NearbySession, signal: AbortSignal, onConnecting: () => void, onProgress: (pct: number) => void,
) {
  const offer = await waitForNearbySignal(session, 'offer', signal)
  onConnecting()
  const { peer, close } = newPeer(signal)
  try {
    const incoming = waitForEvent(peer, 'datachannel', signal, connectionTimeout, 'A direct connection could not be opened. Check that both devices are on the same Wi-Fi.')
      .then(event => {
        const channel = (event as RTCDataChannelEvent).channel
        channel.addEventListener('close', close, { once: true })
        return collectFiles(channel, signal, onProgress)
      })
    const answer = async () => {
      await peer.setRemoteDescription({ type: 'offer', sdp: offer })
      await sendSignal(session, await localSignal(peer, await peer.createAnswer(), signal), signal)
    }
    const [files] = await Promise.all([incoming, answer()])
    // The sender closes the channel when the acknowledgement arrives.
    return files
  } catch (error) {
    close()
    throw error
  }
}
