import { afterEach, expect, it, vi } from 'vitest'
import { createFileShare, type UploadProgress } from '@/lib/client-api'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('shows connecting until the browser starts sending bytes, then confirms the upload before sharing', async () => {
  const progress: UploadProgress[] = []
  let requestStarted: (request: UploadRequest) => void
  class UploadRequest extends EventTarget {
    upload = { onprogress: (_event: { lengthComputable: boolean; loaded: number }) => {} }
    status = 200
    onload = () => {}
    onloadend = () => {}
    open() {}
    setRequestHeader() {}
    send() { requestStarted(this) }
  }
  const started = new Promise<UploadRequest>(resolve => { requestStarted = resolve })
  vi.stubGlobal('XMLHttpRequest', UploadRequest)
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({
      uploadId: 'upload-fixture',
      files: [{ key: 'fixture-key', uploadUrl: 'https://storage.example.test/fixture', contentType: 'text/plain' }],
    }))
    .mockResolvedValueOnce(Response.json({ code: '123456' })))

  const file = new File(['abcd'], 'example.txt', { type: 'text/plain' })
  const share = createFileShare([file], 300, status => progress.push(status), new AbortController().signal)
  const xhr = await started
  expect(progress).toEqual([
    { stage: 'preparing', total: 4 },
    { stage: 'connecting', total: 4 },
  ])
  xhr.upload.onprogress({ lengthComputable: true, loaded: 2 })
  expect(progress.at(-1)).toEqual({ stage: 'uploading', total: 4, uploaded: 2, completed: 0 })
  xhr.onload()
  xhr.onloadend()
  expect(await share).toMatchObject({ code: '123456' })
  expect(progress.slice(-2)).toEqual([
    { stage: 'uploading', total: 4, uploaded: 4, completed: 1 },
    { stage: 'finishing', total: 4 },
  ])
})
