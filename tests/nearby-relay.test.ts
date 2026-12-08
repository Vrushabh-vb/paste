import { afterEach, expect, it, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { MemoryStorage } from './helpers/memory-storage'
import { authorizeNearbyRelay, closeNearby, joinNearby, readNearby, startNearby, writeNearby } from '@/lib/server/nearby'
import { advertise, deviceInbox, inviteDevice } from '@/lib/server/nearby-devices'
import { nearbyIceServers } from '@/lib/server/nearby-relay'

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })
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
