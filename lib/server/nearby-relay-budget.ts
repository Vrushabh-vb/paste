import { MB, NEARBY_FILE_LIMITS, PREFIX_NEARBY, RELAY_BUDGET_EXHAUSTED } from '@/lib/config'
import type { NearbyStore } from './nearby'
import { ShareError } from './shares'

export const RELAY_BUDGET_PREFIX = PREFIX_NEARBY + 'relay-budget/'
export const relayMonth = (now: number) => new Date(now).toISOString().slice(0, 7)
const maxBudgetGB = 900

function monthlyBudgetBytes() {
  const gb = Number(process.env.NEARBY_RELAY_MONTHLY_GB ?? maxBudgetGB)
  return Number.isFinite(gb) && gb > 0 ? Math.floor(Math.min(gb, maxBudgetGB) * 1_000_000_000) : 0
}

export function relayCredentialTtl(now: number) {
  const date = new Date(now)
  const nextMonth = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1)
  // Leave time for the provider to issue the credential before the month changes.
  return Math.min(3600, Math.floor((nextMonth - now) / 1000) - 10)
}

export async function reserveNearbyRelay(store: NearbyStore, fileBytes: number, now = Date.now()) {
  if (!Number.isSafeInteger(fileBytes) || fileBytes < 1 || fileBytes > NEARBY_FILE_LIMITS.total) {
    throw new ShareError('Invalid nearby file size.', 400)
  }

  // Charge each peer independently because either or both may use TURN.
  // The allowance covers expected payload and overhead, not measured provider egress.
  const reservedBytes = Math.ceil(fileBytes * 1.25) + 4 * MB
  const key = RELAY_BUDGET_PREFIX + relayMonth(now)
  const limit = monthlyBudgetBytes()
  for (let attempt = 0; attempt < 8; attempt++) {
    const record = await store.getVersioned(key)
    const used: unknown = record ? JSON.parse(record.body) : 0
    if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) {
      throw new ShareError('The relay budget could not be checked. Try a direct transfer.', 503)
    }
    if (used + reservedBytes > limit) throw new ShareError(RELAY_BUDGET_EXHAUSTED, 429)
    const status = await store.put(key, JSON.stringify(used + reservedBytes), {
      contentType: 'application/json',
      ...(record ? { ifMatch: record.etag } : { ifNoneMatch: true }),
    })
    if (status === 'ok') return
  }
  throw new ShareError('The relay budget is busy. Try again or use a direct transfer.', 503)
}
