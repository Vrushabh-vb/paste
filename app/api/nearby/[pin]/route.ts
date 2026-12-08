import { handleError, json, limited, readJson } from '@/lib/server/http'
import { closeNearby, getNearbyStorage, joinNearby, readNearby, writeNearby } from '@/lib/server/nearby'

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
    const limit = await limited(req, 'nearbySignal')
    if (limit) return limit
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
    await closeNearby(getNearbyStorage(), (await params).pin, req.headers.get('authorization'))
    return json({ ok: true })
  } catch (err) {
    return handleError(err, 'nearby:close')
  }
}
