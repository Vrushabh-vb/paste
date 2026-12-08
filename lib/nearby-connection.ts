import { request } from './client-api'

export type NearbySession = { pin: string; token: string; expiresInMs: number; expected?: { count: number; bytes: number }; deviceName?: string; trickle?: boolean }
export type JoinedNearbySession = NearbySession & { comparison: string }
type Signals = { comparison?: string; offer?: string; answer?: string; closed?: boolean; trickle?: boolean; candidates?: string[] }

const endpoint = '/api/nearby'
const directFailed = 'These devices could not reach each other directly. Try the same private Wi-Fi or a phone hotspot. Guest networks and VPNs can block this connection.'
const timedSignal = (signal?: AbortSignal) => signal
  ? AbortSignal.any([signal, AbortSignal.timeout(12_000)])
  : AbortSignal.timeout(12_000)

export function supportsNearby() {
  return typeof RTCPeerConnection === 'function' && typeof AbortSignal.any === 'function'
}

export function startNearbySession() {
  return request<NearbySession>(endpoint + '?trickle', { method: 'POST', signal: timedSignal() })
}

export function joinNearbySession(pin: string) {
  return request<JoinedNearbySession>(endpoint + '/' + pin + '?trickle', { method: 'POST', signal: timedSignal() })
}

function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    function abort() { clearTimeout(timer); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
  })
}

async function signalRequest<T>(session: NearbySession, signal: AbortSignal, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('Authorization', 'Bearer ' + session.token)
  // Reads, repeated descriptions, and candidate batches are all idempotent.
  for (let attempt = 0; ; attempt++) {
    try {
      return await request<T>(endpoint + '/' + session.pin, { ...init, headers, cache: 'no-store', signal: timedSignal(signal) })
    } catch (error) {
      signal.throwIfAborted()
      const status = (error as { status?: number }).status
      if (status && status < 500) throw error
      if (attempt >= 2) throw new Error('The pairing service could not be reached. Check your internet connection and try again.')
      await pause(400 * (attempt + 1), signal)
    }
  }
}

async function readSignals(session: NearbySession, signal: AbortSignal) {
  const state = await signalRequest<Signals>(session, signal)
  if (state.closed) throw new Error('The other device ended the nearby transfer.')
  return state
}

export async function waitForNearbySignal<K extends 'comparison' | 'offer'>(session: NearbySession, field: K, signal: AbortSignal) {
  while (true) {
    const state = await readSignals(session, signal)
    if (state[field]) return state as Signals & Record<K, string>
    await pause(1000, signal)
  }
}

export async function endNearbySession(session: NearbySession) {
  await signalRequest(session, AbortSignal.timeout(6000), { method: 'DELETE' }).catch(() => undefined)
}

function publish(session: NearbySession, body: { sdp?: string; candidates?: string[] }, signal: AbortSignal) {
  return signalRequest(session, signal, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}

async function exchange(
  peer: RTCPeerConnection, session: NearbySession, offer: string | undefined, signal: AbortSignal,
  onNegotiated: () => void,
): Promise<never> {
  const outgoing: string[] = []
  peer.onicecandidate = event => {
    if (event.candidate) outgoing.push(event.candidate.candidate)
  }
  if (offer) await peer.setRemoteDescription({ type: 'offer', sdp: offer })
  const description = offer ? await peer.createAnswer() : await peer.createOffer()
  await peer.setLocalDescription(description)
  if (!session.trickle) {
    // Old clients exchange complete SDP and do not poll for candidates.
    while (peer.iceGatheringState !== 'complete') await pause(100, signal)
  }
  const sdp = session.trickle ? description.sdp : peer.localDescription?.sdp
  if (!sdp) throw new Error('This browser could not prepare a nearby connection.')
  await publish(session, { sdp, candidates: session.trickle ? outgoing.splice(0) : undefined }, signal)

  if (offer) onNegotiated()
  let applied = 0
  while (true) {
    if (session.trickle && outgoing.length) await publish(session, { candidates: outgoing.splice(0) }, signal)
    const remote = await readSignals(session, signal)
    if (!peer.remoteDescription && remote.answer) {
      await peer.setRemoteDescription({ type: 'answer', sdp: remote.answer })
      onNegotiated()
    }
    if (peer.remoteDescription) {
      // Signaling stores an ordered, append-only list per peer, including the end marker.
      const candidates = remote.candidates ?? []
      while (applied < candidates.length) {
        await peer.addIceCandidate({ candidate: candidates[applied++], sdpMLineIndex: 0 })
      }
    }
    await pause(1000, signal)
  }
}

export async function withNearbyChannel<T>(
  session: NearbySession,
  side: { label: string } | { offer: string },
  signal: AbortSignal,
  transfer: (channel: RTCDataChannel, peer: RTCPeerConnection) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted()
  const setup = new AbortController()
  const setupSignal = AbortSignal.any([signal, setup.signal])
  const peer = new RTCPeerConnection({
    iceServers: session.trickle ? [{ urls: 'stun:stun.cloudflare.com:3478' }] : [],
  })
  const close = () => { signal.removeEventListener('abort', close); peer.close() }
  signal.addEventListener('abort', close, { once: true })
  let timer = setTimeout(() => setup.abort(new Error('Pairing took too long. Keep both pages open and get a new PIN.')), 60_000)
  const onNegotiated = () => {
    if (setupSignal.aborted) return
    clearTimeout(timer)
    timer = setTimeout(() => setup.abort(new Error(directFailed)), 45_000)
  }
  const ready = new Promise<RTCDataChannel>((resolve, reject) => {
    setupSignal.addEventListener('abort', () => reject(setupSignal.reason), { once: true })
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'failed') reject(new Error(directFailed))
    }
    if ('label' in side) {
      const channel = peer.createDataChannel(side.label)
      channel.onopen = () => resolve(channel)
    } else {
      peer.ondatachannel = event => resolve(event.channel)
    }
  })

  try {
    const offer = 'offer' in side ? side.offer : undefined
    const channel = await Promise.race([ready, exchange(peer, session, offer, setupSignal, onNegotiated)])
    clearTimeout(timer)
    setup.abort()
    peer.onicecandidate = null
    peer.onconnectionstatechange = null
    const result = await transfer(channel, peer)
    if ('offer' in side) {
      // Let the sender receive the final acknowledgement before releasing the transport.
      const grace = setTimeout(close, 10_000)
      channel.addEventListener('close', () => { clearTimeout(grace); close() }, { once: true })
    } else close()
    return result
  } catch (error) {
    close()
    throw error
  } finally {
    clearTimeout(timer)
    setup.abort()
  }
}
