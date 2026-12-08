import { createHmac, randomBytes } from 'node:crypto'

const stun: RTCIceServer = { urls: 'stun:stun.cloudflare.com:3478' }

function localRelayUrls() {
  return (process.env.NEARBY_TURN_URLS ?? '').split(',').map(url => url.trim()).filter(url =>
    /^turns?:(?:[\w.-]+|\[[\da-fA-F:]+\])(?::\d+)?(?:\?transport=(?:tcp|udp))?$/.test(url))
}

export function hasNearbyRelay() {
  return Boolean((localRelayUrls().length && process.env.NEARBY_TURN_SECRET) || (process.env.TURN_KEY_ID && process.env.TURN_KEY_API_TOKEN))
}

export async function nearbyIceServers(ttl = 3600): Promise<RTCIceServer[]> {
  const urls = localRelayUrls()
  if (urls.length && process.env.NEARBY_TURN_SECRET) {
    const username = Math.floor(Date.now() / 1000 + ttl) + ':' + randomBytes(12).toString('hex')
    const credential = createHmac('sha1', process.env.NEARBY_TURN_SECRET).update(username).digest('base64')
    return [stun, { urls, username, credential }]
  }
  if (!hasNearbyRelay()) return [stun]
  try {
    const response = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' +
      encodeURIComponent(process.env.TURN_KEY_ID!) + '/credentials/generate-ice-servers', {
      method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(4000),
      headers: { Authorization: 'Bearer ' + process.env.TURN_KEY_API_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl }),
    })
    if (response.ok) {
      const { iceServers } = await response.json()
      if (Array.isArray(iceServers)) {
        const servers: RTCIceServer[] = [stun]
        for (const entry of iceServers) {
          if (typeof entry?.username !== 'string' || typeof entry.credential !== 'string') continue
          const urls = [entry.urls].flat().filter(url => typeof url === 'string' && /^turns?:turn\.cloudflare\.com:(3478|5349|443|80)(\?transport=(udp|tcp))?$/.test(url))
          if (urls.length) servers.push({ urls, username: entry.username, credential: entry.credential })
        }
        return servers
      }
    }
  } catch { /* Direct candidates still work if credential generation is unavailable. */ }
  return [stun]
}
