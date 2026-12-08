import { afterEach, expect, it, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { GET as getNearby } from '@/app/api/nearby/[pin]/route'
import { RELAY_BUDGET_PREFIX, relayCredentialTtl, reserveNearbyRelay } from '@/lib/server/nearby-relay-budget'
import { setStorageForTests } from '@/lib/server/storage'
import { MemoryStorage } from './helpers/memory-storage'
import { authorizeNearbyRelay, closeNearby, isOldNearbyKey, joinNearby, readNearby, startNearby, writeNearby } from '@/lib/server/nearby'
import { advertise, deviceInbox, inviteDevice } from '@/lib/server/nearby-devices'
import { nearbyIceServers } from '@/lib/server/nearby-relay'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  setStorageForTests(null)
})
const sdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'
const candidate = 'candidate:2 1 udp 40 192.0.2.1 4100 typ relay'

it('restricts relay credentials and candidates to paired, opted-in sessions', async () => {
  vi.stubEnv('NEARBY_TURN_URLS', 'turn:relay.example.org:3478,turns:relay.example.org:443?transport=tcp')
  vi.stubEnv('NEARBY_TURN_SECRET', 'test-secret')
  const store = new MemoryStorage()
  const sender = await startNearby(store, Date.now(), true, undefined, true)
  const auth = 'Bearer ' + sender.token
  await expect(authorizeNearbyRelay(store, sender.pin, auth)).rejects.toThrow()
  const receiver = await joinNearby(store, sender.pin, true)
  expect(receiver.relay).toBe(true)
  await expect(authorizeNearbyRelay(store, sender.pin, null)).rejects.toThrow()
  await authorizeNearbyRelay(store, sender.pin, auth)
  const [, turn] = await nearbyIceServers()
  expect(turn.credential).toEqual(createHmac('sha1', 'test-secret').update(turn.username!).digest('base64'))
  await writeNearby(store, sender.pin, auth, sdp, [candidate])
  const other = 'Bearer ' + receiver.token
  expect((await readNearby(store, sender.pin, other)).candidates).toEqual([candidate])
  await closeNearby(store, sender.pin, other, 'relay')
  await closeNearby(store, sender.pin, auth)
  expect(await readNearby(store, sender.pin, auth)).toEqual({ closed: true, failure: 'relay' })
  await expect(authorizeNearbyRelay(store, sender.pin, auth)).rejects.toThrow()
  const direct = await startNearby(store, Date.now(), true)
  await joinNearby(store, direct.pin, true)
  await expect(authorizeNearbyRelay(store, direct.pin, 'Bearer ' + direct.token)).rejects.toThrow()
  await expect(writeNearby(store, direct.pin, 'Bearer ' + direct.token, sdp, [candidate])).rejects.toThrow()
})

it('uses the provider’s temporary TURN credentials and retains STUN on outage', async () => {
  vi.stubEnv('TURN_KEY_ID', 'sample')
  vi.stubEnv('TURN_KEY_API_TOKEN', 'server-only')
  vi.stubEnv('NEARBY_TURN_SECRET', '')
  const urls = ['turns:turn.cloudflare.com:443?transport=tcp']
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ iceServers: [{ urls, username: 'short', credential: 'temporary' }] }))
    .mockRejectedValueOnce(new Error('timeout'))
  vi.stubGlobal('fetch', fetcher)
  expect(await nearbyIceServers()).toContainEqual({ urls, username: 'short', credential: 'temporary' })
  expect(await nearbyIceServers()).toEqual([{ urls: 'stun:stun.cloudflare.com:3478' }])
})

it('appends playful aliases to chosen names and shows the sender identity before acceptance', async () => {
  const store = new MemoryStorage()
  const receiver = await advertise(store, 'home', '  Mira  ')
  expect(receiver.name).toMatch(/^Mira · \w+ \w+$/)
  await expect(advertise(store, 'home', 'a'.repeat(41))).rejects.toThrow()
  await inviteDevice(store, 'home', receiver.id, 2, 40, false, 'Dev')
  expect(await deviceInbox(store, 'home', receiver.id, 'Bearer ' + receiver.token, 'poll')).toMatchObject({
    invite: { count: 2, bytes: 40, from: expect.stringMatching(/^Dev · /) },
  })
})


it('admits concurrent peers only when the shared monthly ledger has room', async () => {
  vi.stubEnv('NEARBY_RELAY_MONTHLY_GB', '0.01')
  const store = new MemoryStorage()
  const month = Date.UTC(2026, 11, 1)
  const next = Date.UTC(2027, 0, 1)
  const reserve = () => reserveNearbyRelay(store, 1_000_000, month)
  const results = await Promise.allSettled([reserve(), reserve(), reserve()])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(results.filter(result => result.status === 'rejected').map(result => result.reason.status)).toEqual([429, 429])
  const key = RELAY_BUDGET_PREFIX + '2026-12'
  expect(Number(await store.get(key))).toBeLessThan(10_000_000)
  expect(isOldNearbyKey(key, next - 1)).toBe(false)
  expect(isOldNearbyKey(key, next)).toBe(true)
  expect(relayCredentialTtl(next - 90_000)).toBe(80)
  await expect(reserveNearbyRelay(store, 1_000_000, next)).resolves.toBeUndefined()
})

it('checks the budget and limits credential issuance to once per participant', async () => {
  vi.stubEnv('NEARBY_RELAY_MONTHLY_GB', '0.01')
  vi.stubEnv('NEARBY_TURN_SECRET', '')
  vi.stubEnv('TURN_KEY_ID', 'test-key')
  vi.stubEnv('TURN_KEY_API_TOKEN', 'test-secret')
  vi.stubEnv('UPSTASH_REDIS_REST_URL', '')
  const createCredentials = vi.fn().mockResolvedValue(Response.json({ iceServers: [{
    urls: 'turns:turn.cloudflare.com:443?transport=tcp', username: 'ephemeral', credential: 'test',
  }] }))
  vi.stubGlobal('fetch', createCredentials)
  const store = new MemoryStorage()
  setStorageForTests(store)
  const sender = await startNearby(store, Date.now(), true, undefined, true, { count: 1, bytes: 1_000_000 })
  const receiver = await joinNearby(store, sender.pin, true)
  expect(receiver.expected).toEqual({ count: 1, bytes: 1_000_000 })
  const getIce = (token: string) => getNearby(new Request('https://example.test/api/nearby/' + sender.pin + '?ice', {
    headers: { Authorization: 'Bearer ' + token },
  }), { params: Promise.resolve({ pin: sender.pin }) })
  const repeated = await Promise.all([getIce(sender.token), getIce(sender.token)])
  expect(repeated.map(response => response.status).sort()).toEqual([200, 409])
  expect((await getIce(receiver.token)).status).toBe(429)
  expect(createCredentials).toHaveBeenCalledOnce()
  const direct = await startNearby(store, Date.now(), true)
  await expect(joinNearby(store, direct.pin, true)).resolves.toMatchObject({ pin: direct.pin })
})

it('fails closed when storage cannot reserve capacity and bounds configured limits', async () => {
  vi.stubEnv('NEARBY_RELAY_MONTHLY_GB', '1000')
  const store = new MemoryStorage()
  const now = Date.UTC(2026, 11, 1)
  const key = RELAY_BUDGET_PREFIX + '2026-12'
  await store.put(key, '899999000000')
  await expect(reserveNearbyRelay(store, 1, now)).rejects.toMatchObject({ status: 429 })
  await store.put(key, '0')
  vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('storage unavailable'))
  await expect(reserveNearbyRelay(store, 1, now)).rejects.toThrow('storage unavailable')
  expect(await store.get(key)).toBe('0')
})
