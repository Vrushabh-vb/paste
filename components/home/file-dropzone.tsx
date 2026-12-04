"use client"

import { useRef } from "react"
import { ArrowUpFromLine, Plus, Radio, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { FileIcon } from "@/components/file-icon"
import { MAX_FILES, type FileLimits } from "@/lib/config"
import { formatFileSize } from "@/lib/format"
import type { StagedFile } from "@/lib/stage-files"
import { cn } from "@/lib/utils"

interface FileDropzoneProps {
  files: StagedFile[]
  limits: FileLimits
  nearby: boolean
  onAdd: (files: File[]) => void
  onRemove: (id: string) => void
  onClear: () => void
  disabled?: boolean
}

export function FileDropzone({ files, limits, nearby, onAdd, onRemove, onClear, disabled }: FileDropzoneProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const total = files.reduce((s, f) => s + f.size, 0)
  const hasFiles = files.length > 0

  const pick = () => inputRef.current?.click()

  return (
    <div className="space-y-4">
      <input
        ref={inputRef}
        type="file"
        multiple
        className="sr-only"
        tabIndex={-1}
        aria-label="Choose files to share"
        onChange={e => {
          if (e.target.files) onAdd(Array.from(e.target.files))
          e.target.value = "" // lets the same file be chosen again after removing it
        }}
      />

      <button
        type="button"
        onClick={pick}
        disabled={disabled}
        className={cn(
          "drop-area group flex w-full flex-col items-center justify-center rounded-xl border border-dashed border-input text-center transition-colors duration-200 disabled:opacity-60",
          hasFiles ? "gap-1 px-4 py-4" : "gap-4 px-4 py-8 sm:min-h-[14rem]",
        )}
      >
        {hasFiles ? (
          <span className="flex items-center gap-2 text-sm font-medium">
            <Plus className="h-4 w-4 text-gold" aria-hidden /> Add more files
          </span>
        ) : (
          <>
            <span className="grid size-12 place-items-center rounded-xl border border-border bg-card text-foreground shadow-sm transition-transform duration-200 group-hover:-translate-y-0.5">
              {nearby ? <Radio className="size-5 text-gold" aria-hidden /> : <ArrowUpFromLine className="size-5" aria-hidden />}
            </span>
            <span className="space-y-1">
              <span className="block text-base font-semibold tracking-tight">Drop your files here</span>
              <span className="block text-sm text-muted-foreground">or <span className="font-medium text-foreground underline decoration-input underline-offset-4">browse files</span></span>
            </span>
          </>
        )}
      </button>
      <p className="px-0.5 text-xs leading-relaxed text-muted-foreground">
        <span className="font-medium text-foreground">{nearby ? "Nearby transfer" : "Cloud upload"}</span>
        {" · "}{formatFileSize(limits.file)} per file · {formatFileSize(limits.total)} total
        {nearby && <span className="mt-0.5 block">Larger files need available browser storage on the receiving device.</span>}
      </p>

      {hasFiles && (
        <div className="animate-fade-in space-y-3">
          <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
            <span className="tabular">
              {files.length} of {MAX_FILES} files · {formatFileSize(total)} selected
            </span>
            <button type="button" onClick={onClear} disabled={disabled} className="rounded font-medium transition-colors hover:text-destructive">
              Remove all
            </button>
          </div>
          <ul className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {files.map(f => (
              <li key={f.id} className="flex items-center gap-3 rounded-xl border border-border bg-card p-2.5 pr-2">
                <FileIcon name={f.name} type={f.type} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium" title={f.name}>{f.name}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {formatFileSize(f.size)} · {f.type}
                  </p>
                </div>
                <Button variant="ghost" size="icon-sm" onClick={() => onRemove(f.id)} disabled={disabled} aria-label={`Remove ${f.name}`}>
                  <X />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
