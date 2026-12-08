import { handleError, json, limited } from '@/lib/server/http'
import { getNearbyStorage, startNearby } from '@/lib/server/nearby'

export async function POST(req: Request) {
  try {
    const limit = await limited(req, 'nearbyCreate')
    if (limit) return limit
    return json(await startNearby(getNearbyStorage(), Date.now(), new URL(req.url).searchParams.has('trickle')), { status: 201 })
  } catch (err) {
    return handleError(err, 'nearby:create')
  }
}
