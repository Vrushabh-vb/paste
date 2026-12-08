import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getStorage, setStorageForTests } from '@/lib/server/storage'

const origin = 'https://preview.example.test'
const preflight = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.stubEnv('R2_ACCOUNT_ID', 'test-account')
  vi.stubEnv('R2_ACCESS_KEY_ID', 'test-key')
  vi.stubEnv('R2_SECRET_ACCESS_KEY', 'test-secret')
  vi.stubEnv('R2_BUCKET_NAME', 'test-bucket')
  preflight.mockReset()
  vi.stubGlobal('fetch', preflight)
})

afterEach(() => {
  setStorageForTests(null)
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('R2 upload preflight', () => {
  it('probes R2 without a signed URL and caches a permitted origin', async () => {
    preflight.mockResolvedValueOnce(new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, PUT',
        'Access-Control-Allow-Headers': 'Content-Type',
      },
    }))
    const storage = getStorage()
    expect(await storage.allowsUploadOrigin?.(origin)).toBe(true)
    expect(await storage.allowsUploadOrigin?.(origin)).toBe(true)
    expect(preflight).toHaveBeenCalledTimes(1)
    expect(preflight).toHaveBeenCalledWith(
      'https://test-account.r2.cloudflarestorage.com/test-bucket/_upload-preflight',
      expect.objectContaining({
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'PUT',
          'Access-Control-Request-Headers': 'content-type',
        },
      }),
    )
  })

  it('rejects the explicit CORS error and leaves an inconclusive probe up to the browser', async () => {
    preflight.mockResolvedValueOnce(new Response('<Error><Message>CORS not configured for this bucket</Message></Error>', { status: 403 }))
    preflight.mockRejectedValueOnce(new Error('Temporary network problem'))
    const storage = getStorage()
    expect(await storage.allowsUploadOrigin?.(origin)).toBe(false)
    expect(await storage.allowsUploadOrigin?.(origin)).toBeUndefined()
  })
})
