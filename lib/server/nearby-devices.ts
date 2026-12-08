import { createHash, createHmac, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import { MAX_FILES, NEARBY_FILE_LIMITS, NEARBY_PIN_TTL_MS, PREFIX_NEARBY } from '@/lib/config'
import { checkNearbyInvite, closeNearby, declineNearby, joinNearby, startNearby, type NearbyStore } from './nearby'
import { ShareError } from './shares'

type Invite = { pin: string; count: number; bytes: number; from?: string; relay?: boolean }
type Device = { id: string; name: string; owner: string; until: number; invite?: Invite }
const slotNow = () => Math.floor(Date.now() / NEARBY_PIN_TTL_MS)
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const gone = () => new ShareError('This device is no longer available. Ask them to tap Ready to receive again.', 404)

export function discoveryNetwork(req: Request) {
  const url = new URL(req.url)
  const local = process.env.NODE_ENV === 'development' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  const address = process.env.VERCEL === '1' ? req.headers.get('x-vercel-forwarded-for')?.trim() || req.headers.get('x-forwarded-for')?.trim() : local ? '127.0.0.1' : ''
  const secret = process.env.CRON_SECRET || process.env.R2_SECRET_ACCESS_KEY || (local && 'localhost')
  if (!address || !isIP(address) || !secret) throw new ShareError('Device discovery is unavailable here. Use a nearby PIN.', 503)
  let network = address
  if (isIP(address) === 6) {
    const [left, right] = new URL('http://[' + address + ']').hostname.slice(1, -1).split('::')
    const head = left ? left.split(':') : []
    const tail = right ? right.split(':') : []
    const groups = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail]
    network = groups.slice(0, 4).join(':') + '::/64'
  }
  return createHmac('sha256', secret).update(url.origin + '/' + network).digest('hex')
}

async function readRoom(store: NearbyStore, network: string, slot: number) {
  const key = PREFIX_NEARBY + slot + '/devices-' + network
  const record = await store.getVersioned(key)
  const devices: Device[] = record ? JSON.parse(record.body) : []
  return { key, etag: record?.etag, devices: devices.filter(d => d.until > Date.now()) }
}

async function changeRoom<T>(store: NearbyStore, network: string, slot: number, change: (devices: Device[]) => T) {
  for (let i = 0; i < 5; i++) {
    const { devices, key, etag } = await readRoom(store, network, slot)
    const result = change(devices)
    const saved = await store.put(key, JSON.stringify(devices), {
      contentType: 'application/json', ...(etag ? { ifMatch: etag } : { ifNoneMatch: true }),
    })
    if (saved === 'ok') return result
  }
  throw new ShareError('Another device changed the list. Please try again.', 409)
}

function deviceSlot(id: unknown) {
  if (typeof id !== 'string' || !/^\d{1,12}-[a-f0-9]{24}$/.test(id)) throw gone()
  const slot = Number(id.split('-')[0])
  if (slot > slotNow() || slot < slotNow() - 1) throw gone()
  return slot
}

export async function listDevices(store: NearbyStore, network: string) {
  const now = slotNow()
  const rooms = await Promise.all([now, now - 1].map(slot => readRoom(store, network, slot)))
  return rooms.flatMap(room => room.devices.filter(d => !d.invite).map(({ id, name }) => ({ id, name })))
}

function friendlyName(nickname: unknown, random: Buffer) {
  if (typeof nickname !== 'string' || nickname.length > 40 || /[\p{Cc}\p{Cf}]/u.test(nickname)) {
    throw new ShareError('Choose a device name of up to 40 characters.', 400)
  }
  const base = nickname.normalize('NFC').trim() || 'My device'
  const adjectives = ['Disco', 'Sleepy', 'Cosmic', 'Zippy', 'Wobbly', 'Turbo', 'Sneaky', 'Bouncy']
  const animals = ['Otter', 'Goose', 'Gecko', 'Panda', 'Badger', 'Duck', 'Ferret', 'Penguin']
  const alias = adjectives[random[0] % adjectives.length] + ' ' + animals[random[1] % animals.length]
  return base + ' · ' + alias
}

export async function advertise(store: NearbyStore, network: string, nickname: unknown = '') {
  const slot = slotNow()
  const random = randomBytes(12)
  const id = slot + '-' + random.toString('hex')
  const token = randomBytes(24).toString('base64url')
  const label = friendlyName(nickname, random)
  return changeRoom(store, network, slot, devices => {
    if (devices.length >= 48) throw new ShareError('This network is busy. Use a nearby PIN.', 429)
    const name = devices.some(device => device.name === label) ? label + ' ' + random.subarray(2, 4).toString('hex').toUpperCase() : label
    devices.push({ id, name, owner: digest(token), until: Date.now() + NEARBY_PIN_TTL_MS })
    return { id, name, token }
  })
}

export async function inviteDevice(store: NearbyStore, network: string, id: unknown, count: number, bytes: number, relay = false, nickname: unknown = '') {
  const slot = deviceSlot(id)
  if (!Number.isInteger(count) || count < 1 || count > MAX_FILES ||
      !Number.isSafeInteger(bytes) || bytes < 1 || bytes > NEARBY_FILE_LIMITS.total) throw new ShareError('Invalid file selection.', 400)
  const available = (devices: Device[]) => {
    const device = devices.find(d => d.id === id)
    if (!device) throw gone()
    if (device.invite) throw new ShareError('Another sender selected this device. Choose another device or use a PIN.', 409)
    return device
  }
  const from = nickname ? friendlyName(nickname, randomBytes(12)) : undefined
  const target = available((await readRoom(store, network, slot)).devices)
  const session = await startNearby(store, Date.now(), true, target.owner, relay, { bytes, count })
  try {
    await changeRoom(store, network, slot, devices => {
      available(devices).invite = { pin: session.pin, count, bytes, from, relay: session.relay }
    })
  } catch (error) {
    await closeNearby(store, session.pin, 'Bearer ' + session.token)
    throw error
  }
  return { ...session, deviceName: target.name, trickle: true }
}

export async function deviceInbox(store: NearbyStore, network: string, id: unknown, auth: string | null, action: 'poll' | 'accept' | 'stop') {
  const slot = deviceSlot(id)
  const token = auth?.match(/^Bearer ([\w-]{32})$/)?.[1]
  if (!token) throw new ShareError('This device is not registered.', 403)
  const owner = digest(token)
  const locate = (devices: Device[]) => {
    const index = devices.findIndex(d => d.id === id && d.owner === owner)
    if (index < 0) throw gone()
    return index
  }
  if (action === 'stop') {
    const removed = await changeRoom(store, network, slot, devices => devices.splice(locate(devices), 1)[0])
    if (removed.invite) await declineNearby(store, removed.invite.pin, token)
    return { ok: true }
  }
  const { devices } = await readRoom(store, network, slot)
  const device = devices[locate(devices)]
  if (action === 'poll') {
    if (!device.invite) return { invite: null }
    await checkNearbyInvite(store, device.invite.pin, token)
    return { invite: { count: device.invite.count, bytes: device.invite.bytes, ...(device.invite.from && { from: device.invite.from }), ...(device.invite.relay && { relay: true }) } }
  }
  if (!device.invite) throw new ShareError('There is no pending transfer.', 409)
  const session = await joinNearby(store, device.invite.pin, true, token)
  return { ...session, deviceName: device.name, expected: { count: device.invite.count, bytes: device.invite.bytes } }
}
