import { RELAY_BUDGET_EXHAUSTED } from './config'
import { request } from './client-api'

export type NearbySession = { pin: string; token: string; relay?: boolean; expiresInMs: number; expected?: { count: number; bytes: number }; deviceName?: string; trickle?: boolean }
export type JoinedNearbySession = NearbySession & { comparison: string }
type Signals = { comparison?: string; offer?: string; answer?: string; closed?: boolean; failure?: keyof typeof failures; trickle?: boolean; candidates?: string[] }

const endpoint = '/api/nearby'
const failures = {
  direct: 'The devices could not open a direct connection. Use private Wi-Fi or a hotspot, or enable an internet relay when available.',
  relay: 'Neither the direct connection nor the encrypted relay could connect. Check that both browsers can reach the network.',
  'relay-budget': RELAY_BUDGET_EXHAUSTED,
  'relay-unavailable': 'A direct connection failed and the relay service could not supply a route. Try a hotspot or contact the site owner.',
}
export class NearbyConnectionError extends Error {
  constructor(readonly failure: keyof typeof failures) { super(failures[failure]) }
}
const timedSignal = (signal?: AbortSignal) => signal
  ? AbortSignal.any([signal, AbortSignal.timeout(12_000)])
  : AbortSignal.timeout(12_000)

export function supportsNearby() {
  return typeof RTCPeerConnection === 'function' && typeof AbortSignal.any === 'function'
}

export function relayAvailability(signal: AbortSignal) {
  return request<{ relayAvailable: boolean }>(endpoint, { signal: timedSignal(signal) })
}

export function startNearbySession(relay = false, files?: { count: number; bytes: number }) {
  const options = new URLSearchParams({ trickle: '' })
  if (relay) {
    options.set('relay', '')
    if (files) {
      options.set('count', String(files.count))
      options.set('bytes', String(files.bytes))
    }
  }
  return request<NearbySession>(endpoint + '?' + options, { method: 'POST', signal: timedSignal() })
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

async function signalRequest<T>(session: NearbySession, signal: AbortSignal, init: RequestInit = {}, query = '') {
  const headers = new Headers(init.headers)
  headers.set('Authorization', 'Bearer ' + session.token)
  // Reads, repeated descriptions, and candidate batches are all idempotent.
  for (let attempt = 0; ; attempt++) {
    try {
      return await request<T>(endpoint + '/' + session.pin + query, { ...init, headers, cache: 'no-store', signal: timedSignal(signal) })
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
  if (state.closed && state.failure && Object.prototype.hasOwnProperty.call(failures, state.failure)) throw new NearbyConnectionError(state.failure)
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

export async function endNearbySession(session: NearbySession, error?: unknown) {
  await signalRequest(session, AbortSignal.timeout(6000), { method: 'DELETE' }, error instanceof NearbyConnectionError ? '?failure=' + error.failure : '').catch(() => undefined)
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
        const candidate = candidates[applied++]
        try {
          await peer.addIceCandidate({ candidate, sdpMLineIndex: 0 })
        } catch (error) {
          // Browsers can reject a single address (for example an unresolvable mDNS host).
          // Other interfaces and relay candidates may still be usable.
          if (!(error instanceof DOMException && error.name === 'OperationError')) throw error
        }
      }
    }
    await pause(1000, signal)
  }
}

export type NearbyRoute = 'direct' | 'relay'

async function selectedRoute(peer: RTCPeerConnection): Promise<NearbyRoute | undefined> {
  const stats = await peer.getStats()
  let selectedId: string | undefined
  let nominated: RTCIceCandidatePairStats | undefined
  stats.forEach(report => {
    if (report.type === 'transport' && report.selectedCandidatePairId) selectedId = report.selectedCandidatePairId
    if (report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded') nominated = report
  })
  const pair: RTCIceCandidatePairStats | undefined = selectedId ? stats.get(selectedId) : nominated
  if (!pair) return
  const local = stats.get(pair.localCandidateId)
  const remote = stats.get(pair.remoteCandidateId)
  if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') return 'relay'
  if (local?.candidateType && remote?.candidateType) return 'direct'
}

export async function withNearbyChannel<T>(
  session: NearbySession,
  side: { label: string } | { offer: string },
  signal: AbortSignal,
  transfer: (channel: RTCDataChannel, peer: RTCPeerConnection) => Promise<T>,
  onRoute?: (route: NearbyRoute) => void,
): Promise<T> {
  signal.throwIfAborted()
  const setup = new AbortController()
  const setupSignal = AbortSignal.any([signal, setup.signal])
  let iceServers: RTCIceServer[] = session.trickle ? [{ urls: 'stun:stun.cloudflare.com:3478' }] : []
  let relayBudgetExhausted = false
  if (session.trickle && session.relay) {
    try {
      iceServers = await request<RTCIceServer[]>(endpoint + '/' + session.pin + '?ice', {
        headers: { Authorization: 'Bearer ' + session.token }, cache: 'no-store', signal: timedSignal(signal),
      })
    } catch (error) {
      signal.throwIfAborted()
      relayBudgetExhausted = error instanceof Error && error.message === RELAY_BUDGET_EXHAUSTED
    }
  }
  signal.throwIfAborted()
  const hasRelay = iceServers.some(server => [server.urls].flat().some(url => /^turns?:/.test(url)))
  const unreachable = new NearbyConnectionError(
    relayBudgetExhausted ? 'relay-budget' : hasRelay ? 'relay' : session.relay ? 'relay-unavailable' : 'direct',
  )
  const peer = new RTCPeerConnection({ iceServers })
  const close = () => { signal.removeEventListener('abort', close); peer.close() }
  signal.addEventListener('abort', close, { once: true })
  let timer = setTimeout(() => setup.abort(new Error('Pairing took too long. Keep both pages open and get a new PIN.')), 60_000)
  const onNegotiated = () => {
    if (setupSignal.aborted) return
    clearTimeout(timer)
    timer = setTimeout(() => setup.abort(unreachable), 45_000)
  }
  const ready = new Promise<RTCDataChannel>((resolve, reject) => {
    setupSignal.addEventListener('abort', () => reject(setupSignal.reason), { once: true })
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'failed') reject(unreachable)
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
    if (onRoute) void selectedRoute(peer).then(route => { if (route && !signal.aborted) onRoute(route) }).catch(() => {})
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
