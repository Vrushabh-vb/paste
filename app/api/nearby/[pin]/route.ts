import { handleError, json, jsonError, limited, readJson } from '@/lib/server/http'
import { relayCredentialTtl, reserveNearbyRelay } from '@/lib/server/nearby-relay-budget'
import { nearbyIceServers } from '@/lib/server/nearby-relay'
import { authorizeNearbyRelay, closeNearby, getNearbyStorage, joinNearby, readNearby, writeNearby } from '@/lib/server/nearby'

type Context = { params: Promise<{ pin: string }> }

export async function POST(req: Request, { params }: Context) {
  try {
    const limit = await limited(req, 'nearbyJoin')
    if (limit) return limit
    return json(await joinNearby(getNearbyStorage(), (await params).pin, new URL(req.url).searchParams.has('trickle')))
  } catch (err) {
    return handleError(err, 'nearby:join')
  }
}

export async function GET(req: Request, { params }: Context) {
  try {
    const ice = new URL(req.url).searchParams.has('ice')
    const limit = await limited(req, ice ? 'nearbyRelay' : 'nearbySignal')
    if (limit) return limit
    if (ice) {
      const store = getNearbyStorage()
      const fileBytes = await authorizeNearbyRelay(store, (await params).pin, req.headers.get('authorization'))
      const now = Date.now()
      const ttlAtStart = relayCredentialTtl(now)
      if (ttlAtStart < 60) return jsonError('The relay budget is resetting. Try again in a minute.', 503)
      await reserveNearbyRelay(store, fileBytes, now)
      const ttl = ttlAtStart - Math.ceil((Date.now() - now) / 1000)
      if (ttl < 60) return jsonError('The relay budget is resetting. Try again in a minute.', 503)
      return json(await nearbyIceServers(ttl))
    }
    return json(await readNearby(getNearbyStorage(), (await params).pin, req.headers.get('authorization')))
  } catch (err) {
    return handleError(err, 'nearby:read')
  }
}

export async function PUT(req: Request, { params }: Context) {
  try {
    const limit = await limited(req, 'nearbySignal')
    if (limit) return limit
    const body = await readJson(req)
    await writeNearby(getNearbyStorage(), (await params).pin, req.headers.get('authorization'), body?.sdp, body?.candidates)
    return json({ ok: true })
  } catch (err) {
    return handleError(err, 'nearby:write')
  }
}

export async function DELETE(req: Request, { params }: Context) {
  try {
    const limit = await limited(req, 'nearbySignal')
    if (limit) return limit
    await closeNearby(getNearbyStorage(), (await params).pin, req.headers.get('authorization'), new URL(req.url).searchParams.get('failure'))
    return json({ ok: true })
  } catch (err) {
    return handleError(err, 'nearby:close')
  }
}
