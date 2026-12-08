"use client"

import { useEffect, useRef, useState } from "react"
import { Check, CloudOff, CloudUpload, FileText, Laptop, Mail, Radio, X } from "lucide-react"
import type { AnimationItem } from "lottie-web"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import type { UploadProgress } from "@/lib/client-api"
import { formatBytes } from "@/lib/format"

function CloudMotion() {
  const host = useRef<HTMLSpanElement>(null)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const preferences = window.matchMedia("(prefers-reduced-motion: reduce)")
    let animation: AnimationItem | undefined
    let revision = 0
    const sync = () => {
      const current = ++revision
      animation?.destroy()
      setReady(false)
      if (preferences.matches) return
      void import("lottie-web/build/player/lottie_light").then(({ default: lottie }) => {
        if (revision !== current || !host.current) return
        animation = lottie.loadAnimation({
          container: host.current,
          renderer: "svg",
          path: "/animations/cloud-upload.json",
          loop: true,
          autoplay: true,
        })
        animation.addEventListener("DOMLoaded", () => {
          if (revision === current) setReady(true)
        })
      }).catch(() => undefined)
    }
    sync()
    preferences.addEventListener("change", sync)
    return () => {
      revision++
      animation?.destroy()
      preferences.removeEventListener("change", sync)
    }
  }, [])

  return (
    <span className="relative grid size-full place-items-center">
      <span ref={host} className="absolute inset-0 grid place-items-center [&_svg]:!h-full [&_svg]:!w-full" />
      {!ready && <CloudUpload className="size-7" />}
    </span>
  )
}

export function TransferMotion({ stage, progress, nearby }: {
  stage: "preparing" | "connecting" | "transferring" | "finishing"
  progress?: number
  nearby?: boolean
}) {
  return (
    <div aria-hidden className="transfer-motion" data-nearby={nearby || undefined} data-stage={stage}>
      <span className="transfer-tile transfer-origin">
        {nearby ? <Laptop className="size-6" /> : <FileText className="size-6" />}
      </span>
      <span className="transfer-lane">
        <span className="transfer-lane-fill" style={{ transform: `scaleX(${(progress ?? 0) / 100})` }} />
        {stage === "connecting" && <i className="transfer-probe" />}
        {stage === "transferring" && nearby && <span className="parcel-position" style={{ left: (progress ?? 0) + "%" }}>
          <span className="parcel-runner"><Mail className="size-5" /><i /><b /></span>
        </span>}
        {stage === "transferring" && !nearby && <i className="transfer-cursor" style={{ left: `${progress ?? 0}%` }} />}
      </span>
      <span className="transfer-tile transfer-destination">
        {stage === "finishing" ? <Check className="transfer-check size-8" strokeWidth={1.8} /> :
          nearby ? <Radio className="size-7" /> : <CloudMotion />}
      </span>
    </div>
  )
}

const LABELS = {
  preparing: "Checking cloud storage",
  connecting: "Connecting to storage",
  uploading: "Uploading files",
  finishing: "Creating your share code",
}

export function UploadActivity({ progress, count, onCancel }: {
  progress: UploadProgress
  count: number
  onCancel: () => void
}) {
  const value = progress.stage === "uploading" ? Math.floor(progress.uploaded / progress.total * 100) : undefined
  const label = progress.stage === "uploading" && value === 100 && progress.completed < count
    ? "Confirming uploads"
    : LABELS[progress.stage]
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.scrollIntoView({ block: "nearest", behavior: "instant" })
    heading.current?.focus({ preventScroll: true })
  }, [])
  return (
    <div className="upload-activity animate-fade-up" data-upload-stage={progress.stage}>
      <TransferMotion
        stage={progress.stage === "uploading" ? "transferring" : progress.stage}
        progress={progress.stage === "finishing" ? 100 : value}
      />
      <div className="relative mx-auto w-full max-w-sm space-y-3">
        <div className="flex items-baseline justify-between gap-3">
          <div>
            <h3 ref={heading} tabIndex={-1} aria-live="polite" className="text-[17px] font-semibold tracking-tight outline-none">
              {label}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground tabular">
              {progress.stage === "uploading"
                ? `${formatBytes(progress.uploaded)} of ${formatBytes(progress.total)} sent`
                : progress.stage === "finishing"
                  ? `${count} ${count === 1 ? "file uploaded" : "files uploaded"}`
                  : `${count} ${count === 1 ? "file" : "files"} · ${formatBytes(progress.total)}`}
            </p>
          </div>
          {value !== undefined && <span className="font-mono text-2xl font-medium tracking-tight text-gold tabular" aria-hidden>{value}%</span>}
        </div>
        {value !== undefined && <Progress className="h-1.5" value={value} aria-label="Upload progress" />}
        {progress.stage === "uploading" && count > 1 && (
          <p className="text-xs text-muted-foreground tabular">{progress.completed} of {count} files confirmed</p>
        )}
        {progress.stage !== "finishing" && (
          <Button variant="ghost" size="sm" onClick={onCancel} className="-ml-2.5">
            <X /> Cancel upload
          </Button>
        )}
      </div>
    </div>
  )
}

export function UploadFailure({ message, blocked, onNearby }: {
  message: string
  blocked: boolean
  onNearby: () => void
}) {
  return (
    <div className="upload-failure flex items-start gap-3 rounded-xl border border-destructive/25 bg-destructive/5 p-3.5">
      <CloudOff className="mt-0.5 size-5 shrink-0 text-destructive" aria-hidden />
      <div className="min-w-0">
        <div role="alert">
          <p className="text-sm font-semibold">{blocked ? "Cloud upload is blocked for this site" : "Upload interrupted"}</p>
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{message}</p>
        </div>
        <Button variant="outline" size="sm" className="mt-3 h-8" onClick={onNearby}>
          <Radio /> Send nearby instead
        </Button>
      </div>
    </div>
  )
}
