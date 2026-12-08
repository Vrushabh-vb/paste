"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { Check, Download, Loader2, Radio } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { TransferMotion } from "@/components/home/upload-activity"
import { relayAvailability } from "@/lib/nearby-connection"
import { formatCountdown, formatFileSize } from "@/lib/format"
import {
  endNearbySession,
  receiveNearbyFiles,
  sendNearbyFiles,
  waitForNearbySignal,
  type JoinedNearbySession,
  type NearbySession,
} from "@/lib/nearby-client"
import type { ReceivedFile, ReceivedFiles } from "@/lib/nearby-files"
import type { StagedFile } from "@/lib/stage-files"
import { cn } from "@/lib/utils"

function useNearbyCountdown(duration: number) {
  const [left, setLeft] = useState(duration)
  useEffect(() => {
    const startedAt = performance.now()
    const timer = setInterval(() => {
      const remaining = Math.max(0, duration - (performance.now() - startedAt))
      setLeft(remaining)
      if (!remaining) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  }, [duration])
  return left
}

function TransferProgress({ percent, action }: { percent: number; action: string }) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span role="status">{action}</span>
        <span className="tabular text-muted-foreground" aria-hidden>{percent}%</span>
      </div>
      <Progress value={percent} aria-label={action} />
    </div>
  )
}

function getError(error: unknown) {
  if (error instanceof Error && error.name !== "TimeoutError") return error.message
  return "The pairing service took too long to respond. Check your internet connection and try again."
}

export function NearbySender({
  files, session, onBack, onRetry, onCloud, onDone,
}: {
  files: StagedFile[]
  session: NearbySession
  onBack: () => void
  onRetry: (relay?: boolean) => Promise<void>
  onCloud?: () => void
  onDone: () => void
}) {
  const [state, setState] = useState<"waiting" | "connecting" | "sending" | "done" | "failed">("waiting")
  const [pair, setPair] = useState<{ comparison: string; trickle?: boolean } | null>(null)
  const comparison = pair?.comparison
  const [route, setRoute] = useState<"direct" | "relay">()
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState("")
  const [canRetryWithRelay, setCanRetryWithRelay] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const timeLeft = useNearbyCountdown(session.expiresInMs)
  const expired = state === "waiting" && timeLeft <= 0
  const failed = state === "failed" || expired
  const count = files.length === 1 ? "1 file" : `${files.length} files`

  useEffect(() => {
    if (!failed || session.relay) return
    const controller = new AbortController()
    void relayAvailability(controller.signal).then(value => {
      if (!controller.signal.aborted) setCanRetryWithRelay(value.relayAvailable)
    }).catch(() => {})
    return () => controller.abort()
  }, [failed, session.relay])

  async function retry(relay?: boolean) {
    setRetrying(true)
    try {
      await onRetry(relay)
    } catch (err) {
      setError(getError(err))
      setState("failed")
      setRetrying(false)
    }
  }

  const approve = useCallback(async (trickle?: boolean) => {
    const signal = controller.current?.signal
    if (!signal || signal.aborted) return
    setState("connecting")
    let failure: unknown
    try {
      await sendNearbyFiles({ ...session, trickle }, files.map(file => file.rawFile), signal, percent => {
        setState("sending")
        setProgress(percent)
      }, setRoute)
      setState("done")
    } catch (err) {
      if (signal.aborted) return
      failure = err
      setError(getError(err))
      setState("failed")
    } finally {
      if (!signal.aborted) void endNearbySession(session, failure)
    }
  }, [session, files])

  useEffect(() => {
    const pending = new AbortController()
    controller.current = pending
    heading.current?.focus()
    waitForNearbySignal(session, "comparison", pending.signal)
      .then(value => {
        if (pending.signal.aborted) return
        if (session.deviceName) void approve(value.trickle)
        else setPair(value)
      })
      .catch(err => {
        if (!pending.signal.aborted) {
          setError(getError(err))
          setState("failed")
        }
      })
    return () => pending.abort()
  }, [session, approve])

  const leave = (next: () => void) => {
    controller.current?.abort()
    void endNearbySession(session)
    next()
  }

  return (
    <section aria-labelledby="nearby-send-title" className="surface animate-fade-up space-y-5 p-5 sm:p-6">
      <div className="flex items-center gap-3">
        <span className="rounded-xl bg-secondary p-2.5 text-gold">
          {state === "done" ? <Check className="size-5" aria-hidden /> : <Radio className="size-5" aria-hidden />}
        </span>
        <h2 ref={heading} tabIndex={-1} id="nearby-send-title" className="font-display text-[1.5rem] font-bold tracking-tight">
          {state === "done" ? "Files sent" : "Send nearby"}
        </h2>
      </div>
      {state === "waiting" && session.deviceName && !expired && (
        <p role="status" className="text-sm">Waiting for <strong>{session.deviceName}</strong> to accept {count}.</p>
      )}
      {state === "waiting" && !session.deviceName && !expired && (
        <>
          <p className="text-sm text-muted-foreground">Open PlainText on the other device and enter this PIN in the receive box.</p>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-secondary/60 px-4 py-3">
            <p className="font-mono text-4xl font-medium tracking-[0.15em] text-gold" aria-label={`PIN ${session.pin.split("").join(" ")}`}>{session.pin}</p>
            <p className="text-sm tabular text-muted-foreground">Expires in {formatCountdown(timeLeft)}</p>
          </div>
          {comparison ? (
            <div className="space-y-3" role="status">
              <p className="text-sm">A device is ready. Confirm it shows <strong className="font-mono">{comparison}</strong> before you send.</p>
              <Button onClick={() => void approve(pair?.trickle)}>Send {count}</Button>
            </div>
          ) : (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden /> Waiting for the other device…
            </p>
          )}
        </>
      )}
      {state === "connecting" && (
        <div className="upload-activity">
          <TransferMotion stage="connecting" nearby />
          <p role="status" className="text-center text-sm text-muted-foreground">{session.relay ? "Finding a secure route between your devices…" : "Finding a direct route between your devices…"}</p>
        </div>
      )}
      {state === "sending" && (
        <div className="upload-activity">
          <TransferMotion stage="transferring" progress={progress} nearby />
          <TransferProgress percent={progress} action={route === "relay" ? "Sending via encrypted relay" : route === "direct" ? "Sending files directly" : "Sending files"} />
        </div>
      )}
      {state === "done" && <p role="status" className="text-sm text-muted-foreground">The receiver got {count}.</p>}
      {failed && <p role="alert" className="text-sm text-destructive">{expired ? (session.deviceName ? "The invitation expired. Try again or use a PIN." : "The PIN expired. Get a new one to try again.") : error}</p>}
      <div className="flex flex-wrap gap-2">
        {failed && canRetryWithRelay && <Button disabled={retrying} onClick={() => void retry(true)}>Get a PIN with relay</Button>}
        {failed && <Button variant={canRetryWithRelay ? "outline" : "default"} disabled={retrying} onClick={() => void retry(session.relay)}>
          {retrying ? "Getting a PIN…" : "Get a new PIN"}
        </Button>}
        {state === "done" ? <Button onClick={onDone}>Done</Button> : (
          <Button disabled={retrying} variant="outline" onClick={() => leave(onBack)}>{failed ? "Back to files" : "Cancel"}</Button>
        )}
        {failed && onCloud && <Button disabled={retrying} variant="outline" onClick={() => leave(onCloud)}>Switch to cloud upload</Button>}
      </div>
    </section>
  )
}

export function NearbyReceiver({
  session, onBack, className,
}: {
  session: JoinedNearbySession
  onBack: () => void
  className?: string
}) {
  const [state, setState] = useState<"waiting" | "connecting" | "receiving" | "done" | "failed">("waiting")
  const [route, setRoute] = useState<"direct" | "relay">()
  const [progress, setProgress] = useState(0)
  const [files, setFiles] = useState<ReceivedFile[]>([])
  const [error, setError] = useState("")
  const heading = useRef<HTMLHeadingElement>(null)
  const transfer = useRef<ReceivedFiles | null>(null)
  const downloadStarted = useRef(false)

  useEffect(() => {
    const pending = new AbortController()
    heading.current?.focus()
    receiveNearbyFiles(session, pending.signal, () => setState("connecting"), percent => {
      setState("receiving")
      setProgress(percent)
    }, setRoute).then(received => {
      if (pending.signal.aborted) {
        received.release?.(false)
        return
      }
      transfer.current = received
      setFiles(received.files)
      setState("done")
    }).catch(err => {
      if (pending.signal.aborted) return
      setError(getError(err))
      setState("failed")
      void endNearbySession(session, err)
    })
    return () => {
      pending.abort()
      transfer.current?.release?.(downloadStarted.current)
      transfer.current = null
    }
  }, [session])

  const download = async (file: ReceivedFile) => {
    downloadStarted.current = true
    try {
      const url = URL.createObjectURL(await file.open())
      const link = document.createElement("a")
      link.href = url
      link.download = file.name
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    } catch {
      toast.error("The browser couldn't open the received file. Try saving it again.")
    }
  }

  return (
    <section aria-labelledby="nearby-receive-title" className={cn("surface animate-fade-up space-y-4 p-5 sm:p-6", className)}>
      <h2 ref={heading} tabIndex={-1} id="nearby-receive-title" className="font-display text-[1.5rem] font-bold tracking-tight">
        {state === "done" ? "Files received" : "Receive nearby"}
      </h2>
      {state === "waiting" && (
        <p role="status" className="text-sm text-muted-foreground">
          {session.deviceName ? "Accepted. Waiting for the sender to connect…" : <>Waiting for the sender. {session.relay && "An encrypted internet relay may be used. "}Ask them to confirm <strong className="font-mono text-foreground">{session.comparison}</strong> on their screen.</>}
        </p>
      )}
      {state === "connecting" && <p role="status" className="text-sm text-muted-foreground">{session.relay ? "Finding a secure route between your devices…" : "Finding a direct route between your devices…"}</p>}
      {state === "receiving" && <div><TransferMotion stage="transferring" progress={progress} nearby /><TransferProgress percent={progress} action={route === "relay" ? "Receiving via encrypted relay" : route === "direct" ? "Receiving files directly" : "Receiving files"} /></div>}
      {state === "failed" && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {state === "done" && (
        <ul className="space-y-2" aria-label="Received files">
          {files.map((file, index) => (
            <li key={index} className="flex items-center gap-3 rounded-xl border border-border p-2.5">
              <div className="min-w-0 flex-1">
                <p title={file.name} className="truncate text-sm font-medium">{file.name}</p>
                <p className="text-xs text-muted-foreground">{formatFileSize(file.size)}</p>
              </div>
              <Button variant="outline" size="icon" onClick={() => void download(file)} aria-label={`Save ${file.name}`}>
                <Download aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Button variant="outline" onClick={() => {
        if (state !== "done") void endNearbySession(session)
        onBack()
      }}>
        {state === "done" ? "Done" : state === "failed" ? "Try another PIN" : "Cancel"}
      </Button>
    </section>
  )
}
