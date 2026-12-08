// Browser-side calls to our API. Every function throws an Error whose message is safe to show to the user.
import type { PublicShare } from '@/lib/server/shares'

export type { PublicShare }

export interface CreatedShare {
  id: string
  code: string
  url: string
  kind: 'text' | 'files'
  createdAt: number
  expiresAt: number
}

export async function request<T>(input: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(input, init)
  } catch (err) {
    if (init?.signal?.aborted) throw err
    throw new Error('Network error. Check your connection and try again.')
  }
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(body?.error || `Request failed (${res.status})`) as Error & { status?: number; code?: string }
    err.status = res.status
    if (typeof body?.code === 'string') err.code = body.code
    throw err
  }
  return body as T
}

const post = <T>(url: string, body: unknown, signal?: AbortSignal) =>
  request<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal })

export const createTextShare = (input: { text: string; ttl: number; allowEditing: boolean; isCode: boolean }) =>
  post<CreatedShare>('/api/share', { kind: 'text', ...input })

export const getShare = (ref: string) => request<PublicShare>(`/api/share/${encodeURIComponent(ref)}`)

export const updateShareText = (ref: string, text: string) =>
  request<PublicShare>(`/api/share/${encodeURIComponent(ref)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  })

// ─── Files ────────────────────────────────────────────────
function putWithProgress(url: string, file: File, contentType: string, onProgress: (loaded: number) => void, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    xhr.setRequestHeader('Content-Type', contentType)
    const abort = () => xhr.abort()
    signal.addEventListener('abort', abort, { once: true })
    xhr.onloadend = () => signal.removeEventListener('abort', abort)
    xhr.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded)
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve()
      reject(new Error(`Upload of "${file.name}" was rejected (${xhr.status}). Please try again.`))
    }
    xhr.onerror = () => {
      // The browser hides the reason. The usual cause is the bucket's CORS policy, so leave a hint for the site owner.
      // (warn, not error: console.error opens Next's full-screen dev overlay for something the UI already reports.)
      console.warn(`[upload] PUT to storage failed. If this happens for every file, "${window.location.origin}" is probably missing from the R2 bucket's CORS AllowedOrigins (see README step 3).`)
      // Origins must match exactly: localhost, 127.0.0.1 and a LAN IP such as 192.168.x.x are all different origins.
      reject(new Error(`Upload of "${file.name}" could not reach cloud storage. Try again or send nearby on the same network.`))
    }
    xhr.onabort = () => reject(signal.reason ?? new Error('Upload cancelled'))
    xhr.send(file)
  })
}

export type UploadProgress =
  | { stage: 'preparing' | 'connecting' | 'finishing'; total: number }
  | { stage: 'uploading'; total: number; uploaded: number; completed: number }

/** Presign -> PUT every file straight to storage (3 at a time) -> finalize into a share. */
export async function createFileShare(
  files: File[],
  ttl: number,
  onProgress: (progress: UploadProgress) => void,
  cancel: AbortSignal,
): Promise<CreatedShare> {
  const total = files.reduce((s, f) => s + f.size, 0)
  const active = new AbortController()
  const cancelUpload = () => active.abort(cancel.reason)
  cancel.addEventListener('abort', cancelUpload, { once: true })
  const signal = active.signal
  try {
    cancel.throwIfAborted()
    onProgress({ stage: 'preparing', total })
    const signed = await post<{ uploadId: string; files: { key: string; uploadUrl: string; contentType: string }[] }>('/api/upload', {
      files: files.map(f => ({ name: f.name, type: f.type || 'application/octet-stream', size: f.size })),
    }, signal)
    const loaded: number[] = new Array(files.length).fill(0)
    let completed = 0
    const report = () => {
      const uploaded = loaded.reduce((a, b) => a + b, 0)
      if (uploaded > 0 && !signal.aborted) onProgress({ stage: 'uploading', total, uploaded, completed })
    }
    onProgress({ stage: 'connecting', total })

    let next = 0
    await Promise.all(
      Array.from({ length: Math.min(3, files.length) }, async () => {
        while (next < files.length) {
          signal.throwIfAborted()
          const i = next++
          await putWithProgress(signed.files[i].uploadUrl, files[i], signed.files[i].contentType, n => {
            loaded[i] = Math.min(n, files[i].size)
            report()
          }, signal)
          loaded[i] = files[i].size
          completed++
          report()
        }
      }),
    )

    signal.throwIfAborted()
    onProgress({ stage: 'finishing', total })
    return await post<CreatedShare>('/api/share', {
      kind: 'files',
      uploadId: signed.uploadId,
      ttl,
      files: files.map((f, i) => ({ key: signed.files[i].key, name: f.name })),
    }, signal)
  } catch (error) {
    active.abort(error)
    throw error
  } finally {
    cancel.removeEventListener('abort', cancelUpload)
  }
}
