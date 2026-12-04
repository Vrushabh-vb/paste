"use client"

import { ChevronDown, Clock3 } from "lucide-react"
import { EXPIRATION_OPTIONS, MAX_FILE_TTL_SECONDS } from "@/lib/config"

const SHORT: Record<string, string> = {
  "5min": "5 min",
  "30min": "30 min",
  "1hour": "1 hour",
  "6hours": "6 hours",
  "12hours": "12 hours",
  "1day": "1 day",
  "3days": "3 days",
  "7days": "7 days",
}

interface ExpiryPickerProps {
  value: string
  onChange: (value: string) => void
  /** Files can only live 24h to keep the service free; text can live 7 days. */
  filesOnly: boolean
  disabled?: boolean
}

export function ExpiryPicker({ value, onChange, filesOnly, disabled }: ExpiryPickerProps) {
  return (
    <label className="flex items-center gap-2.5 text-sm text-muted-foreground">
      <Clock3 className="size-4 shrink-0" aria-hidden />
      <span>Expires in</span>
      <span className="relative">
        <select
          value={value}
          onChange={event => onChange(event.target.value)}
          disabled={disabled}
          className="h-10 appearance-none rounded-lg border border-border bg-card pl-3 pr-8 text-sm font-medium text-foreground disabled:opacity-60"
        >
          {Object.entries(SHORT).filter(([key]) => !filesOnly || EXPIRATION_OPTIONS[key] <= MAX_FILE_TTL_SECONDS).map(([key, label]) => (
            <option key={key} value={key}>{label}</option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2" aria-hidden />
      </span>
    </label>
  )
}
