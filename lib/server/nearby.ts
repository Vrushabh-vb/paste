import { createHash, randomBytes, randomInt } from 'node:crypto'
import { MAX_FILES, NEARBY_FILE_LIMITS, NEARBY_PIN_REGEX, NEARBY_PIN_TTL_MS, PREFIX_NEARBY } from '@/lib/config'
import { RELAY_BUDGET_PREFIX, relayMonth } from './nearby-relay-budget'
import { hasNearbyRelay } from './nearby-relay'
import { ShareError } from './shares'
import { getStorage, type Storage } from './storage'

export type NearbyStore = Pick<Storage, 'getVersioned' | 'put'>
type FileSelection = { bytes: number; count: number }

type Session = {
  expiresAt: number
  target?: string
  sender: string
  receiver?: string
  comparison?: string
  offer?: string
  answer?: string
  trickle?: boolean
  senderIce?: string[]
  receiverIce?: string[]
  relay?: boolean
  relayFiles?: FileSelection
  relayClaims?: Partial<Record<"sender" | "receiver", true>>
  failure?: string
  closed?: boolean
}

const tokenPattern = /^[a-zA-Z0-9_-]{32}$/
const hash = (token: string) => createHash('sha256').update(token).digest('hex')
const newToken = () => randomBytes(24).toString('base64url')
const slotAt = (now: number) => Math.floor(now / NEARBY_PIN_TTL_MS)
const keyFor = (slot: number, pin: string) => `${PREFIX_NEARBY}${slot}/${pin}`
const pinMissing = () => new ShareError('PIN expired or unavailable. Ask the sender for a new one.', 404)
const writeOptions = { contentType: 'application/json' }

// The last digit encodes the time slot parity. A PIN can only address one of
// the two slots that can still contain live sessions, even at a slot boundary.
export function isOldNearbyKey(key: string, now: number) {
  if (key.startsWith(RELAY_BUDGET_PREFIX)) return key.slice(RELAY_BUDGET_PREFIX.length) < relayMonth(now)
  return Number(key.split('/')[1]) < slotAt(now) - 1
}

export function getNearbyStorage(): NearbyStore {
  if (process.env.NODE_ENV !== 'development' || process.env.R2_ACCOUNT_ID) return getStorage()

  // Local development can pair two browsers without R2 credentials.
  const globals = globalThis as typeof globalThis & {
    plaintextNearbySessions?: Map<string, { body: string; etag: string }>
  }
  const objects = globals.plaintextNearbySessions ??= new Map()
  return {
    async getVersioned(key) {
      return objects.get(key) ?? null
    },
    async put(key, body, options) {
      const existing = objects.get(key)
      if (options?.ifNoneMatch && existing) return 'exists'
      if (options?.ifMatch && options.ifMatch !== existing?.etag) return 'exists'
      if (!existing) {
        for (const oldKey of objects.keys()) if (isOldNearbyKey(oldKey, Date.now())) objects.delete(oldKey)
      }
      objects.set(key, { body, etag: newToken() })
      return 'ok'
    },
  }
}

export async function startNearby(store: NearbyStore, now = Date.now(), trickle = false, target?: string, allowRelay = false, files?: FileSelection) {
  const slot = slotAt(now)
  const token = newToken()
  const relay = allowRelay && trickle && hasNearbyRelay() || undefined
  if (relay && files && (!Number.isSafeInteger(files.bytes) || files.bytes < 1 || files.bytes > NEARBY_FILE_LIMITS.total ||
    !Number.isInteger(files.count) || files.count < 1 || files.count > MAX_FILES)) {
    throw new ShareError('Invalid nearby file selection.', 400)
  }
  const session: Session = { relay, relayFiles: relay ? files : undefined, expiresAt: now + NEARBY_PIN_TTL_MS, sender: hash(token), trickle, target }
  for (let attempt = 0; attempt < 12; attempt++) {
    const pin = String(randomInt(5000) * 2 + slot % 2).padStart(4, '0')
    const written = await store.put(keyFor(slot, pin), JSON.stringify(session), { ...writeOptions, ifNoneMatch: true })
    if (written === 'ok') return { pin, token, relay, expiresInMs: NEARBY_PIN_TTL_MS }
  }
  throw new ShareError('Could not create a nearby PIN. Please try again.', 503)
}

async function readSession(store: NearbyStore, pin: string, now = Date.now()) {
  if (!NEARBY_PIN_REGEX.test(pin)) throw pinMissing()
  const current = slotAt(now)
  const slot = current - (Number(pin[3]) % 2 === current % 2 ? 0 : 1)
  const key = keyFor(slot, pin)
  const record = await store.getVersioned(key)
  if (!record) throw pinMissing()
  const session: Session = JSON.parse(record.body)
  if (session.expiresAt <= now) throw pinMissing()
  return { key, session, etag: record.etag }
}

async function updateSession<T>(
  store: NearbyStore,
  pin: string,
  update: (session: Session) => T,
) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { key, session, etag } = await readSession(store, pin)
    const result = update(session)
    const written = await store.put(key, JSON.stringify(session), { ...writeOptions, ifMatch: etag })
    if (written === 'ok') return result
  }
  throw new ShareError('The nearby connection changed. Please try again.', 409)
}

export async function joinNearby(store: NearbyStore, pin: string, trickle = false, targetToken?: string) {
  const token = targetToken ?? newToken()
  const comparison = String(randomInt(100, 1000))
  return updateSession(store, pin, session => {
    if (session.closed) throw pinMissing()
    if (session.target && (!targetToken || session.target !== hash(targetToken))) throw pinMissing()
    if (targetToken && !session.target) throw pinMissing()
    if (session.receiver && !(targetToken && session.receiver === hash(targetToken))) throw new ShareError('Another device has already entered this PIN.', 409)
    session.receiver = hash(token)
    session.comparison ??= comparison
    session.trickle = Boolean(session.trickle && trickle)
    return { pin, token, relay: session.trickle && session.relay || undefined, comparison: session.comparison, trickle: session.trickle, expected: session.relayFiles, expiresInMs: Math.max(0, session.expiresAt - Date.now()) }
  })
}

function credentialDigest(authorization: string | null) {
  const credential = authorization?.match(/^Bearer (.+)$/i)?.[1]
  if (credential && tokenPattern.test(credential)) return hash(credential)
  throw new ShareError('This device is not part of the nearby transfer.', 403)
}

function getRole(session: Session, digest: string) {
  if (digest === session.sender) return 'sender'
  if (digest === session.receiver) return 'receiver'
  throw new ShareError('This device is not part of the nearby transfer.', 403)
}

export async function readNearby(store: NearbyStore, pin: string, authorization: string | null) {
  const digest = credentialDigest(authorization)
  const { session } = await readSession(store, pin)
  const role = getRole(session, digest)
  if (session.closed) return session.failure ? { closed: true, failure: session.failure } : { closed: true }
  const trickle = session.trickle || undefined
  if (role === 'sender') return { comparison: session.comparison, answer: session.answer, trickle, candidates: session.receiverIce }
  return { offer: session.offer, trickle, candidates: session.senderIce }
}

function isIceCandidate(line: unknown): line is string {
  // One application m-line and ICE component. Empty marks the end of gathering.
  return typeof line === 'string' && (line === '' || (line.length <= 1024 && !/[\r\n]/.test(line) &&
    /^candidate:\S+ 1 (?:udp|tcp) \d+ \S+ \d+ typ (?:host|srflx|prflx|relay)(?: |$)/i.test(line)))
}

export async function writeNearby(store: NearbyStore, pin: string, authorization: string | null, sdp: unknown, candidates?: unknown) {
  const digest = credentialDigest(authorization)
  if (sdp !== undefined && (typeof sdp !== 'string' || Buffer.byteLength(sdp) > 16_384 ||
    !sdp.startsWith('v=0') || !/^m=application /m.test(sdp) || sdp.match(/^m=/gm)?.length !== 1)) {
    throw new ShareError('Invalid nearby connection data.', 400)
  }
  if (candidates !== undefined && (!Array.isArray(candidates) || candidates.length > 64 || !candidates.every(isIceCandidate))) {
    throw new ShareError('Invalid nearby network candidates.', 400)
  }
  const embedded = typeof sdp === 'string' ? sdp.split(/\r?\n/).filter(line => line.startsWith('a=candidate:')) : []
  if (embedded.some(line => !isIceCandidate(line.slice(2)))) {
    throw new ShareError('Nearby sharing needs a direct network connection.', 400)
  }
  await updateSession(store, pin, session => {
    const role = getRole(session, digest)
    if (session.closed) throw pinMissing()
    const lines = [...embedded, ...(Array.isArray(candidates) ? candidates : [])]
    if ((!session.relay || !session.trickle) && lines.some(line => / typ relay(?: |$)/i.test(line))) {
      throw new ShareError('This session uses direct connections only.', 400)
    }
    if (!session.receiver) throw new ShareError('Wait for the receiver to enter the PIN.', 409)
    if (role === 'receiver' && !session.offer) throw new ShareError('Wait for the sender to approve.', 409)
    const field = role === 'sender' ? 'offer' : 'answer'
    if (typeof sdp === 'string') {
      if (!session.trickle && !embedded.length) throw new ShareError('Missing nearby network candidates.', 400)
      if (session[field] && session[field] !== sdp) throw new ShareError('This device has already connected.', 409)
      session[field] = sdp
    } else if (!session[field] || !Array.isArray(candidates)) {
      throw new ShareError('Missing nearby connection data.', 400)
    }
    if (Array.isArray(candidates)) {
      if (!session.trickle) throw new ShareError('This session uses complete descriptions.', 400)
      const ice = role === 'sender' ? 'senderIce' : 'receiverIce'
      const merged = [...new Set<string>([...(session[ice] ?? []), ...candidates])]
      if (merged.length > 64) throw new ShareError('Too many nearby network candidates.', 400)
      session[ice] = merged
    }
  })
}

export async function authorizeNearbyRelay(store: NearbyStore, pin: string, authorization: string | null) {
  const digest = credentialDigest(authorization)
  return updateSession(store, pin, session => {
    const role = getRole(session, digest)
    if (session.closed || !session.relay || !session.trickle || !session.receiver) {
      throw new ShareError('Relay access is unavailable for this session.', 403)
    }
    session.relayClaims ??= {}
    if (session.relayClaims[role]) {
      throw new ShareError('This device already requested relay access. Use a fresh PIN to try again.', 409)
    }
    session.relayClaims[role] = true
    // Older clients did not send file sizes when creating a PIN.
    return session.relayFiles?.bytes ?? NEARBY_FILE_LIMITS.total
  })
}

export async function closeNearby(store: NearbyStore, pin: string, authorization: string | null, failure?: string | null) {
  const digest = credentialDigest(authorization)
  await updateSession(store, pin, session => {
    getRole(session, digest)
    if (!session.closed && ['direct', 'relay', 'relay-unavailable', 'relay-budget'].includes(failure ?? '')) session.failure = failure!
    session.closed = true
    delete session.offer
    delete session.answer
    delete session.senderIce
    delete session.receiverIce
  })
}

export async function checkNearbyInvite(store: NearbyStore, pin: string, token: string) {
  const { session } = await readSession(store, pin)
  if (session.target !== hash(token)) throw pinMissing()
  if (session.closed) throw new ShareError('The sender cancelled this transfer. Tap Ready to receive to try again.', 404)
}

export async function declineNearby(store: NearbyStore, pin: string, token: string) {
  await updateSession(store, pin, session => {
    if (session.target !== hash(token)) throw pinMissing()
    if (!session.receiver) session.closed = true
  })
}
