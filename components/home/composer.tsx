"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { CloudUpload, Loader2, Paperclip, Radio, Send, Type } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { ExpiryPicker } from "@/components/home/expiry-picker"
import { FileDropzone } from "@/components/home/file-dropzone"
import { DevicePicker } from "@/components/home/nearby-discovery"
import { NearbySender } from "@/components/home/nearby-transfer"
import { UploadActivity, UploadFailure } from "@/components/home/upload-activity"
import { createFileShare, createTextShare, type CreatedShare, type UploadProgress } from "@/lib/client-api"
import {
  CLOUD_FILE_LIMITS,
  DEFAULT_EXPIRATION,
  DEFAULT_TTL_SECONDS,
  EXPIRATION_OPTIONS,
  MAX_FILE_TTL_SECONDS,
  MAX_TEXT_BYTES,
  MB,
  NEARBY_FILE_LIMITS,
  UPLOAD_ORIGIN_BLOCKED,
} from "@/lib/config"
import { looksLikeCode } from "@/lib/detect-code"
import { formatBytes, utf8Length } from "@/lib/format"
import { endNearbySession, startNearbySession, supportsNearby, type NearbySession } from "@/lib/nearby-client"
import { needsDisk } from "@/lib/nearby-files"
import { nameClipboardFile, stageFiles, type StagedFile } from "@/lib/stage-files"
import { saveToHistory, type ShareHistoryItem } from "@/lib/store"
import { cn } from "@/lib/utils"

type Mode = "text" | "files"

function OptionTile({
  id,
  title,
  description,
  checked,
  onChange,
  disabled,
}: {
  id: string
  title: string
  description: string
  checked: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
}) {
  return (
    <label
      htmlFor={id}
      className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-border bg-muted/30 p-3.5 transition-colors hover:bg-muted/60"
    >
      <span className="space-y-0.5">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs leading-relaxed text-muted-foreground">{description}</span>
      </span>
      <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} className="mt-0.5" />
    </label>
  )
}

export function Composer({ onCreated }: { onCreated: (created: CreatedShare) => void }) {
  const [mode, setMode] = useState<Mode>("files")
  const [content, setContent] = useState("")
  const [files, setFiles] = useState<StagedFile[]>([])
  const [expiration, setExpiration] = useState(DEFAULT_EXPIRATION)
  const [allowEditing, setAllowEditing] = useState(false)
  const [autoShare, setAutoShare] = useState(false)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<UploadProgress | null>(null)
  const [uploadError, setUploadError] = useState<{ message: string; blocked: boolean } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [nearby, setNearby] = useState(false)
  const [choosingDevice, setChoosingDevice] = useState(false)
  const [nearbySession, setNearbySession] = useState<NearbySession | null>(null)
  const uploadController = useRef<AbortController | null>(null)

  const filesRef = useRef(files)
  filesRef.current = files
  const busyRef = useRef(busy)
  busyRef.current = busy || choosingDevice || !!nearbySession

  useEffect(() => () => uploadController.current?.abort(), [])

  useEffect(() => {
    try {
      const saved = localStorage.getItem("autoPaste")
      if (saved !== null) setAutoShare(saved === "true")
    } catch {
      /* storage unavailable: keep default */
    }
  }, [])

  const changeAutoShare = (value: boolean) => {
    setAutoShare(value)
    try {
      localStorage.setItem("autoPaste", String(value))
    } catch {
      /* ignore */
    }
  }

  // Files can only live 24h: don't leave a longer expiry selected when switching to files.
  useEffect(() => {
    if (mode === "files" && EXPIRATION_OPTIONS[expiration] > MAX_FILE_TTL_SECONDS) setExpiration("1day")
  }, [mode, expiration])

  const addFiles = useCallback((incoming: File[]) => {
    if (incoming.length === 0 || busyRef.current) return 0
    const previousCount = filesRef.current.length
    const { files: next, errors } = stageFiles(filesRef.current, incoming, NEARBY_FILE_LIMITS)
    errors.slice(0, 3).forEach(message => toast.error(message))
    setUploadError(null)
    filesRef.current = next
    setFiles(next)
    if (next.length > 0) setMode("files")
    return next.length - previousCount
  }, [])

  // Drop files anywhere on the page, or paste a screenshot, from either tab.
  useEffect(() => {
    let depth = 0
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types?.includes("Files")
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e) || busyRef.current) return
      depth++
      setDragging(true)
    }
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) setDragging(false)
    }
    const onOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault()
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth = 0
      setDragging(false)
      addFiles(Array.from(e.dataTransfer?.files ?? []))
    }
    const onPaste = (e: ClipboardEvent) => {
      const pasted = Array.from(e.clipboardData?.files ?? [])
      // Spreadsheet/Word copies carry an image *and* text: only treat it as a file when there is no text.
      if (pasted.length === 0 || e.clipboardData?.getData("text/plain")) return
      e.preventDefault()
      const added = addFiles(pasted.map(f => nameClipboardFile(f)))
      if (added > 0) toast.success(added === 1 ? "File added from clipboard" : `${added} files added`)
    }
    window.addEventListener("dragenter", onEnter)
    window.addEventListener("dragleave", onLeave)
    window.addEventListener("dragover", onOver)
    window.addEventListener("drop", onDrop)
    window.addEventListener("paste", onPaste)
    return () => {
      window.removeEventListener("dragenter", onEnter)
      window.removeEventListener("dragleave", onLeave)
      window.removeEventListener("dragover", onOver)
      window.removeEventListener("drop", onDrop)
      window.removeEventListener("paste", onPaste)
    }
  }, [addFiles])

  const textBytes = utf8Length(content)
  const tooLarge = textBytes > MAX_TEXT_BYTES
  const sendLocally = mode === "files" && nearby
  const requiresNearby = needsDisk(files)
  const cloudBlocked = mode === "files" && !nearby && requiresNearby
  const canSubmit = mode === "text" ? content.trim().length > 0 && !tooLarge : files.length > 0 && !cloudBlocked

  const submit = async (override?: string) => {
    if (busyRef.current) return
    const text = override ?? content
    if (mode === "text") {
      if (!text.trim()) return
      if (utf8Length(text) > MAX_TEXT_BYTES) {
        return void toast.error(`That's over ${MAX_TEXT_BYTES / MB} MB. Save it as a file and upload it instead.`)
      }
    } else if (!canSubmit) {
      return
    }

    busyRef.current = true
    setBusy(true)
    setProgress(null)
    setUploadError(null)
    try {
      if (sendLocally) {
        if (!supportsNearby()) throw new Error("This browser does not support nearby sharing. Try a current browser or use cloud upload.")
        setChoosingDevice(true)
        return
      }
      const ttl = EXPIRATION_OPTIONS[expiration] ?? DEFAULT_TTL_SECONDS
      let created: CreatedShare
      let type: ShareHistoryItem["type"]
      if (mode === "text") {
        const isCode = looksLikeCode(text)
        type = isCode ? "code" : "text"
        created = await createTextShare({ text, ttl, allowEditing, isCode })
      } else {
        type = files.length > 1 ? "multi" : "file"
        const active = new AbortController()
        uploadController.current = active
        created = await createFileShare(files.map(f => f.rawFile), ttl, setProgress, active.signal)
      }
      // Store what the server decided (it may shorten the expiry), not what we asked for.
      saveToHistory({ code: created.code, url: created.url, type, createdAt: created.createdAt, expiresAt: created.expiresAt })
      onCreated(created)
    } catch (err) {
      const message = err instanceof Error ? err.message : "Something went wrong. Please try again."
      if (uploadController.current?.signal.aborted) toast.info("Upload cancelled. Your files are still selected.")
      else if (uploadController.current) {
        const blocked = err instanceof Error && "code" in err && err.code === UPLOAD_ORIGIN_BLOCKED
        setUploadError({ message, blocked })
      }
      else toast.error(message)
    } finally {
      uploadController.current = null
      busyRef.current = false
      setBusy(false)
      setProgress(null)
    }
  }

  const onTextPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = e.clipboardData.getData("text")
    // "Share on paste" only fires into an empty box, so pasting a snippet into existing text never surprises you.
    if (autoShare && pasted.trim() && content.trim() === "") {
      e.preventDefault()
      setContent(pasted)
      void submit(pasted)
    }
  }

  const idleLabel =
    mode === "text"
      ? "Create share"
      : sendLocally
        ? "Choose nearby device"
      : files.length === 0
        ? "Upload files"
        : `Upload ${files.length} ${files.length === 1 ? "file" : "files"}`
  const label = busy ? (sendLocally ? "Getting a PIN…" : "Creating share…") : idleLabel

  const nearbyFiles = { count: files.length, bytes: files.reduce((total, file) => total + file.size, 0) }

  if (choosingDevice) {
    return <DevicePicker count={nearbyFiles.count} bytes={nearbyFiles.bytes}
      onSession={session => { setChoosingDevice(false); setNearbySession(session) }}
      onBack={() => setChoosingDevice(false)} />
  }

  if (nearbySession) {
    return (
      <NearbySender
        key={nearbySession.token}
        onRetry={async relay => {
          const fresh = await startNearbySession(relay, nearbyFiles)
          void endNearbySession(nearbySession)
          setNearbySession(fresh)
        }}
        session={nearbySession}
        files={files}
        onBack={() => setNearbySession(null)}
        onCloud={requiresNearby ? undefined : () => { setNearby(false); setNearbySession(null) }}
        onDone={() => { setFiles([]); setNearbySession(null) }}
      />
    )
  }

  return (
    <>
      {dragging && (
        <div
          aria-hidden
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-6 backdrop-blur-sm animate-fade-in"
        >
          <div className="flex h-full max-h-[28rem] w-full max-w-3xl flex-col items-center justify-center gap-3 rounded-3xl border-2 border-dashed border-gold-soft bg-card/90 shadow-2xl">
            <CloudUpload className="h-10 w-10 text-gold" />
            <p className="text-2xl font-semibold tracking-tight">Drop to share</p>
            <p className="text-sm text-muted-foreground">Release anywhere on the page</p>
          </div>
        </div>
      )}

      <section aria-labelledby="composer-title" className="surface overflow-hidden">
        <Tabs value={mode} onValueChange={v => setMode(v as Mode)}>
          <div className="flex min-h-[4.25rem] flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-6">
            <h2 id="composer-title" className="sr-only">Send</h2>
            <TabsList aria-label="Share content" className="h-10 rounded-lg border border-border bg-muted/65 p-0.5">
              <TabsTrigger value="files" disabled={busy} className="h-8 rounded-md px-3 sm:min-w-24 sm:px-4">
                <Paperclip aria-hidden /> Files
                {files.length > 0 && (
                  <span className="hidden rounded bg-secondary px-1.5 font-mono text-[10px] font-semibold leading-5 text-secondary-foreground sm:inline">
                    {files.length}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="text" disabled={busy} className="h-8 rounded-md px-3 sm:min-w-28 sm:px-4">
                <Type className="hidden sm:block" aria-hidden /> Text or code
              </TabsTrigger>
            </TabsList>
            {mode === "files" && (
              <label htmlFor="opt-nearby" className="flex cursor-pointer items-center gap-2.5 text-sm font-medium">
                <Radio className={cn("hidden size-4 sm:block", nearby ? "text-gold" : "text-muted-foreground")} aria-hidden />
                <span>Nearby</span>
                <Switch id="opt-nearby" aria-label="Send nearby" checked={nearby} onCheckedChange={value => {
                  setNearby(value)
                  if (value) setUploadError(null)
                }} disabled={busy} />
              </label>
            )}
          </div>

          <div className="p-4 sm:p-6">
            <TabsContent value="text" className="mt-0">
              <div className="relative">
                <Textarea
                  value={content}
                  onChange={e => setContent(e.target.value)}
                  onPaste={onTextPaste}
                  onKeyDown={e => {
                    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                      e.preventDefault()
                      void submit()
                    }
                  }}
                  disabled={busy}
                  spellCheck={false}
                  aria-label="Text or code to share"
                  aria-invalid={tooLarge}
                  placeholder="Paste text or code here…"
                  className="min-h-[160px] resize-y pb-9 font-mono text-[13.5px] leading-relaxed sm:min-h-[180px]"
                />
                <span
                  className={cn(
                    "pointer-events-none absolute bottom-3 right-4 text-xs tabular",
                    tooLarge ? "font-medium text-destructive" : "text-muted-foreground",
                  )}
                >
                  {formatBytes(textBytes)} / {MAX_TEXT_BYTES / MB} MB
                </span>
              </div>
            </TabsContent>

            <TabsContent value="files" className="mt-0 space-y-4">
              {progress ? <UploadActivity progress={progress} count={files.length} onCancel={() => uploadController.current?.abort()} /> : (
                <>
                  <FileDropzone
                    files={files}
                    limits={nearby ? NEARBY_FILE_LIMITS : CLOUD_FILE_LIMITS}
                    nearby={nearby}
                    onAdd={addFiles}
                    onRemove={id => {
                      const next = files.filter(f => f.id !== id)
                      filesRef.current = next
                      setFiles(next)
                    }}
                    onClear={() => {
                      filesRef.current = []
                      setFiles([])
                    }}
                    disabled={busy}
                  />
                  {cloudBlocked && (
                    <p role="status" className="rounded-xl border border-gold-soft/35 bg-secondary/70 px-3.5 py-2.5 text-sm text-secondary-foreground">
                      These files exceed the cloud limit. Turn on <strong>Send nearby</strong> to keep them in the transfer.
                    </p>
                  )}
                  {uploadError && (
                    <UploadFailure
                      message={uploadError.message}
                      blocked={uploadError.blocked}
                      onNearby={() => { setNearby(true); setUploadError(null) }}
                    />
                  )}
                </>
              )}
            </TabsContent>

            {!progress && <div className="mt-5 space-y-4 border-t border-border pt-4">
              {mode === "text" && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <OptionTile
                    id="opt-edit"
                    title="Allow editing"
                    description="Anyone with the link can edit"
                    checked={allowEditing}
                    onChange={setAllowEditing}
                    disabled={busy}
                  />
                  <OptionTile
                    id="opt-paste"
                    title="Share on paste"
                    description="Shares instantly when you paste"
                    checked={autoShare}
                    onChange={changeAutoShare}
                    disabled={busy}
                  />
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3">
                {sendLocally ? (
                  <span className="text-sm text-muted-foreground">Send directly to a nearby device</span>
                ) : (
                  <ExpiryPicker value={expiration} onChange={setExpiration} filesOnly={mode === "files"} disabled={busy} />
                )}
                <Button size="lg" className="ml-auto w-full rounded-lg sm:w-auto" disabled={busy || !canSubmit} onClick={() => void submit()}>
                  {busy ? <Loader2 className="animate-spin" /> : mode === "files" && !nearby ? <CloudUpload /> : <Send />}
                  {label}
                  {mode === "text" && !busy && (
                    <kbd className="ml-1 hidden rounded border border-primary-foreground/25 px-1.5 py-0.5 font-mono text-[10.5px] font-normal opacity-70 sm:inline">
                      Ctrl ↵
                    </kbd>
                  )}
                </Button>
              </div>
            </div>}
          </div>
        </Tabs>
      </section>
    </>
  )
}
