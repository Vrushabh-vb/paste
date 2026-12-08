import { getNearbyStorage } from '@/lib/server/nearby'
import { advertise, deviceInbox, discoveryNetwork, inviteDevice, listDevices } from '@/lib/server/nearby-devices'
import { handleError, json, jsonError, limited, readJson } from '@/lib/server/http'

export async function GET(req: Request) {
  try {
    const limit = await limited(req, 'nearbyDiscovery')
    if (limit) return limit
    const id = new URL(req.url).searchParams.get('id')
    const store = getNearbyStorage()
    const network = discoveryNetwork(req)
    return json(id ? await deviceInbox(store, network, id, req.headers.get('authorization'), 'poll') : await listDevices(store, network))
  } catch (error) { return handleError(error, 'nearby:discovery') }
}

export async function POST(req: Request) {
  try {
    const body = await readJson(req)
    const ownerAction = body?.action === 'accept' || body?.action === 'stop'
    const limit = await limited(req, ownerAction ? 'nearbyDiscovery' : 'nearbyCreate')
    if (limit) return limit
    const store = getNearbyStorage()
    const network = discoveryNetwork(req)
    switch (body?.action) {
      case 'ready': return json(await advertise(store, network, body.name), { status: 201 })
      case 'invite': return json(await inviteDevice(store, network, body.id, body.count, body.bytes, body.relay === true, body.name))
      case 'accept':
      case 'stop': return json(await deviceInbox(store, network, body.id, req.headers.get('authorization'), body.action))
      default: return jsonError('Unknown nearby action.', 400)
    }
  } catch (error) { return handleError(error, 'nearby:device') }
}
