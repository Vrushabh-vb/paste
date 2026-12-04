"use client"

import { useState } from "react"
import { Composer } from "@/components/home/composer"
import { ReceiveCard } from "@/components/home/receive-card"
import { ShareResult } from "@/components/home/share-result"
import { SiteFooter } from "@/components/site-footer"
import { SiteHeader } from "@/components/site-header"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { CreatedShare } from "@/lib/client-api"

export default function HomePage() {
  const [created, setCreated] = useState<CreatedShare | null>(null)

  return (
    <TooltipProvider delayDuration={200}>
      <div className="home-transfer flex min-h-screen flex-col bg-background">
        <SiteHeader />

        <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-4 pb-12 sm:px-6 md:pb-20">
          <section className="pb-6 pt-8 sm:pb-8 sm:pt-14 lg:pt-[4.5rem]">
            <h1 className="font-display text-[2.375rem] font-semibold leading-[1.08] tracking-[-0.045em] sm:text-5xl">
              Send &amp; receive
            </h1>
            <p className="mt-2 max-w-lg text-pretty text-sm leading-relaxed text-muted-foreground sm:mt-3 sm:text-base">
              Share files or text across devices. Use a nearby PIN on the same network, or a share code from anywhere.
            </p>
          </section>

          <div className="transfer-board grid md:grid-cols-[minmax(0,1fr)_19rem] lg:grid-cols-[minmax(0,1fr)_21rem]">
            <ReceiveCard className="transfer-board-receive order-first md:order-last" refreshKey={created?.id} />
            <div className="transfer-board-send min-w-0">
              {created ? <ShareResult created={created} onReset={() => setCreated(null)} /> : <Composer onCreated={setCreated} />}
            </div>
          </div>
        </main>

        <SiteFooter />
      </div>
    </TooltipProvider>
  )
}
