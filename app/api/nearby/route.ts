import { handleError, json, limited } from '@/lib/server/http'
import { getNearbyStorage, startNearby } from '@/lib/server/nearby'
import { hasNearbyRelay } from '@/lib/server/nearby-relay'

export async function GET() {
  return json({ relayAvailable: hasNearbyRelay() })
}

export async function POST(req: Request) {
  try {
    const limit = await limited(req, 'nearbyCreate')
    if (limit) return limit
    const options = new URL(req.url).searchParams
    const files = options.has('bytes') || options.has('count')
      ? { bytes: Number(options.get('bytes')), count: Number(options.get('count')) }
      : undefined
    return json(await startNearby(getNearbyStorage(), Date.now(), options.has('trickle'), undefined, options.has('relay'), files), { status: 201 })
  } catch (err) {
    return handleError(err, 'nearby:create')
  }
}
