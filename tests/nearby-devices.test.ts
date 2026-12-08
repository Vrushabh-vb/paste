import { afterEach, describe, expect, it, vi } from 'vitest'
import { NEARBY_FILE_LIMITS, NEARBY_PIN_TTL_MS } from '@/lib/config'
import { readNearbyManifest } from '@/lib/nearby-files'
import { closeNearby, joinNearby, readNearby, writeNearby } from '@/lib/server/nearby'
import { advertise, deviceInbox, discoveryNetwork, inviteDevice, listDevices } from '@/lib/server/nearby-devices'
import { MemoryStorage } from './helpers/memory-storage'

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

describe('Nearby device discovery', () => {
  it('scopes the anonymous list to the network, with a private inbox and explicit acceptance', async () => {
    const store = new MemoryStorage()
    const receiver = await advertise(store, 'home')
    expect(await listDevices(store, 'guest')).toEqual([])
    expect(await listDevices(store, 'home')).toEqual([{ id: receiver.id, name: receiver.name }])
    await expect(inviteDevice(store, 'guest', receiver.id, 1, 120)).rejects.toThrow()
    const sender = await inviteDevice(store, 'home', receiver.id, 1, 120)
    expect(await listDevices(store, 'home')).toEqual([])
    const auth = 'Bearer ' + sender.token
    await expect(deviceInbox(store, 'home', receiver.id, auth, 'accept')).rejects.toThrow()
    await expect(joinNearby(store, sender.pin, true)).rejects.toThrow()
    await expect(writeNearby(store, sender.pin, auth, 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n')).rejects.toThrow()
    const receiverAuth = 'Bearer ' + receiver.token
    expect(await deviceInbox(store, 'home', receiver.id, receiverAuth, 'poll')).toEqual({ invite: { count: 1, bytes: 120 } })
    const accept = () => deviceInbox(store, 'home', receiver.id, receiverAuth, 'accept')
    const accepted = await accept()
    expect(await accept()).toEqual(expect.objectContaining({ token: receiver.token, expected: { count: 1, bytes: 120 } }))
    expect(accepted).toMatchObject({ pin: sender.pin, deviceName: receiver.name })
    await deviceInbox(store, 'home', receiver.id, receiverAuth, 'stop')
    expect(await readNearby(store, sender.pin, auth)).toMatchObject({ comparison: expect.any(String), trickle: true })
    expect(() => readNearbyManifest('[{"name":"x","size":121}]', NEARBY_FILE_LIMITS, { count: 1, bytes: 120 })).toThrow('changed')
  })

  it('allows a single sender and propagates decline and sender cancellation', async () => {
    const store = new MemoryStorage()
    const receiver = await advertise(store, 'home')
    const claim = () => inviteDevice(store, 'home', receiver.id, 1, 120)
    const attempts = await Promise.allSettled([claim(), claim()])
    expect(attempts.map(a => a.status).sort()).toEqual(['fulfilled', 'rejected'])
    const first = attempts.find(a => a.status === 'fulfilled')!.value
    await deviceInbox(store, 'home', receiver.id, 'Bearer ' + receiver.token, 'stop')
    expect(await readNearby(store, first.pin, 'Bearer ' + first.token)).toEqual({ closed: true })
    const again = await advertise(store, 'home')
    const other = await inviteDevice(store, 'home', again.id, 1, 120)
    await closeNearby(store, other.pin, 'Bearer ' + other.token)
    await expect(deviceInbox(store, 'home', again.id, 'Bearer ' + again.token, 'poll')).rejects.toThrow('cancelled')
  })

  it('lists live devices across a slot boundary and expires stale listings', async () => {
    vi.useFakeTimers()
    const start = 20 * NEARBY_PIN_TTL_MS - 10
    vi.setSystemTime(start)
    const store = new MemoryStorage()
    const receiver = await advertise(store, 'home')
    vi.setSystemTime(start + 15)
    expect(await listDevices(store, 'home')).toHaveLength(1)
    vi.setSystemTime(start + NEARBY_PIN_TTL_MS)
    expect(await listDevices(store, 'home')).toEqual([])
    await expect(inviteDevice(store, 'home', receiver.id, 1, 120)).rejects.toThrow()
  })

  it('groups IPv6 devices by prefix and fails closed when the deployment cannot identify a network', () => {
    vi.stubEnv('VERCEL', '1')
    vi.stubEnv('CRON_SECRET', 'test-room-key')
    const net = (ip: string) => discoveryNetwork(new Request('https://example.test', { headers: { 'x-vercel-forwarded-for': ip } }))
    expect(net('2001:db8:ab::1')).toEqual(net('2001:db8:ab::beef'))
    expect(net('2001:db8:ab::1')).not.toEqual(net('2001:db8:ac::1'))
    expect(() => net('')).toThrow()
    vi.stubEnv('VERCEL', '')
    expect(() => net('192.0.2.1')).toThrow()
  })
})
