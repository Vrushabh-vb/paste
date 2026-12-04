"use client"

import { useEffect, useRef, useState } from "react"
import { CloudUpload, FileText, Laptop, Radio, ShieldCheck, X } from "lucide-react"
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
  stage: "preparing" | "transferring" | "finishing"
  progress?: number
  nearby?: boolean
}) {
  return (
    <div aria-hidden className="transfer-motion" data-stage={stage}>
      <span className="transfer-tile transfer-origin">
        {nearby ? <Laptop className="size-6" /> : <FileText className="size-6" />}
      </span>
      <span className="transfer-lane">
        <span className="transfer-lane-fill" style={{ transform: `scaleX(${(progress ?? 0) / 100})` }} />
        <i /><i /><i />
      </span>
      <span className="transfer-tile transfer-destination">
        {stage === "finishing" ? <ShieldCheck className="size-7" /> :
          nearby ? <Radio className="size-7" /> : <CloudMotion />}
      </span>
    </div>
  )
}

const LABELS = {
  preparing: "Preparing upload",
  uploading: "Uploading files",
  finishing: "Creating your share code",
}

export function UploadActivity({ progress, count, onCancel }: {
  progress: UploadProgress
  count: number
  onCancel: () => void
}) {
  const value = progress.stage === "uploading" ? Math.floor(progress.uploaded / progress.total * 100) : undefined
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.scrollIntoView({ block: "nearest", behavior: "instant" })
    heading.current?.focus({ preventScroll: true })
  }, [])
  return (
    <div className="upload-activity animate-fade-up">
      <TransferMotion
        stage={progress.stage === "uploading" ? "transferring" : progress.stage}
        progress={progress.stage === "finishing" ? 100 : value}
      />
      <div className="relative mx-auto w-full max-w-sm space-y-3">
        <div className="flex items-baseline justify-between gap-3">
          <div>
            <h3 ref={heading} tabIndex={-1} aria-live="polite" className="text-[17px] font-semibold tracking-tight outline-none">
              {LABELS[progress.stage]}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground tabular">
              {progress.stage === "uploading"
                ? `${formatBytes(progress.uploaded)} of ${formatBytes(progress.total)}`
                : `${count} ${count === 1 ? "file" : "files"} · ${formatBytes(progress.total)}`}
            </p>
          </div>
          {value !== undefined && <span className="font-mono text-lg font-semibold text-gold" aria-hidden>{value}%</span>}
        </div>
        {value !== undefined ? <Progress className="h-2" value={value} aria-label="Upload progress" /> :
          <div className="upload-indeterminate" aria-hidden />}
        {progress.stage !== "finishing" && (
          <Button variant="ghost" size="sm" onClick={onCancel} className="-ml-2.5">
            <X /> Cancel upload
          </Button>
        )}
      </div>
    </div>
  )
}
