"use client"

import { useEffect, useRef, useState } from "react"
import { Laptop, Radio } from "lucide-react"
import { Button } from "@/components/ui/button"
import { request } from "@/lib/client-api"
import { relayAvailability } from "@/lib/nearby-connection"
import { formatFileSize } from "@/lib/format"
import { startNearbySession, supportsNearby, type JoinedNearbySession, type NearbySession } from "@/lib/nearby-client"

type Device = { id: string; name: string }
type Registration = Device & { token: string }
type Invitation = { count: number; bytes: number; from?: string; relay?: boolean }
const endpoint = "/api/nearby/devices"
let ownDeviceId: string | undefined

function useDeviceName() {
  const [name, setName] = useState("")
  useEffect(() => {
    try { setName(localStorage.getItem("nearby-device-name") ?? "") } catch { /* private browsing */ }
  }, [])
  function change(value: string) {
    setName(value)
    try { localStorage.setItem("nearby-device-name", value) } catch { /* keep the in-memory name */ }
  }
  return { name, change }
}

function NameField({ name, change }: ReturnType<typeof useDeviceName>) {
  return <label className="grid gap-1 text-xs font-medium">
    Your device name
    <input value={name} onChange={event => change(event.target.value)} maxLength={40} placeholder="My device"
      className="h-10 w-full rounded-lg border border-input bg-background px-3 text-sm" />
  </label>
}

function act<T>(action: string, fields: object = {}, token?: string) {
  const headers = new Headers({ "Content-Type": "application/json" })
  if (token) headers.set("Authorization", "Bearer " + token)
  return request<T>(endpoint, {
    method: "POST", headers, body: JSON.stringify({ action, ...fields }), signal: AbortSignal.timeout(12000),
  })
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "The device list could not be reached. Try a PIN."
}

export function DevicePicker({ count, bytes, onSession, onBack }: {
  count: number; bytes: number; onSession: (session: NearbySession) => void; onBack: () => void
}) {
  const nickname = useDeviceName()
  const [relayAvailable, setRelayAvailable] = useState(false)
  const [relay, setRelay] = useState(false)
  const [devices, setDevices] = useState<Device[]>([])
  const [error, setError] = useState("")
  const [discoveryError, setDiscoveryError] = useState("")
  const [pending, setPending] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    void relayAvailability(controller.signal)
      .then(result => { if (!controller.signal.aborted) setRelayAvailable(result.relayAvailable) }).catch(() => {})
    async function refresh() {
      try {
        const list = await request<Device[]>(endpoint, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) })
        if (!controller.signal.aborted) { setDevices(list.filter(d => d.id !== ownDeviceId)); setDiscoveryError("") }
      } catch (err) {
        if (!controller.signal.aborted) { setDiscoveryError(message(err)); setDevices([]) }
      }
      if (!controller.signal.aborted) timer = setTimeout(refresh, 4000)
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [])

  async function select(device?: Device) {
    setPending(true)
    setError("")
    try {
      const session = device
        ? await act<NearbySession>("invite", { id: device.id, count, bytes, relay, name: nickname.name.trim() || "My device" })
        : await startNearbySession(relay, { count, bytes })
      onSession(session)
    } catch (err) { setError(message(err)); setPending(false) }
  }
  return (
    <section className="surface space-y-4 p-5 sm:p-6" aria-label="Choose a nearby device">
      <h2 className="font-display text-2xl font-bold">Choose a device</h2>
      <p className="text-sm text-muted-foreground">{count} {count === 1 ? "file" : "files"} · {formatFileSize(bytes)}</p>
      <NameField {...nickname} />
      {relayAvailable && <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={relay} onChange={event => setRelay(event.target.checked)} />
        Allow an encrypted internet relay if Wi-Fi cannot connect
      </label>}
      {devices.length ? <ul className="space-y-2">{devices.map(device => (
        <li key={device.id}><Button className="w-full justify-start" variant="outline" disabled={pending} onClick={() => void select(device)}>
          <Laptop aria-hidden />{device.name}
        </Button></li>
      ))}</ul> : <p role="status" className="text-sm">On the other device, open PlainText and tap <strong>Ready to receive</strong>.</p>}
      {(error || discoveryError) && <p role="alert" className="text-sm text-destructive">{error || discoveryError}</p>}
      <div className="flex gap-2">
        <Button disabled={pending} variant="outline" onClick={() => void select()}>Use a PIN instead</Button>
        <Button disabled={pending} variant="ghost" onClick={onBack}>Back</Button>
      </div>
    </section>
  )
}

export function ReadyToReceive({ onAccept }: { onAccept: (session: JoinedNearbySession) => void }) {
  const nickname = useDeviceName()
  const [device, setDevice] = useState<Registration | null>(null)
  const [invite, setInvite] = useState<Invitation | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const stopped = useRef<string | null>(null)
  useEffect(() => {
    if (!device) return
    const registration = device
    ownDeviceId = registration.id
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const state = await request<{ invite: Invitation | null }>(endpoint + "?id=" + registration.id, {
          headers: { Authorization: "Bearer " + registration.token },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        })
        if (!controller.signal.aborted) { setInvite(state.invite); setError("") }
      } catch (err) {
        if (controller.signal.aborted) return
        setError(message(err))
        if ((err as { status?: number }).status === 404) { setDevice(null); setInvite(null); return }
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 2000)
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
      ownDeviceId = undefined
      if (stopped.current !== registration.id) void act("stop", { id: registration.id }, registration.token).catch(() => {})
    }
  }, [device])

  async function ready() {
    setBusy(true)
    setError("")
    try {
      if (!supportsNearby()) throw new Error("Nearby sharing requires a browser with WebRTC support.")
      setDevice(await act<Registration>("ready", { name: nickname.name }))
    } catch (err) { setError(message(err)) } finally { setBusy(false) }
  }

  async function stop() {
    if (!device) return
    setBusy(true)
    try {
      await act("stop", { id: device.id }, device.token)
      stopped.current = device.id
      setDevice(null)
      setInvite(null)
      setError("")
    } catch (err) { setError(message(err)) } finally { setBusy(false) }
  }

  async function accept() {
    if (!device) return
    setBusy(true)
    try {
      onAccept(await act<JoinedNearbySession>("accept", { id: device.id }, device.token))
    } catch (err) { setError(message(err)); setInvite(null); setDevice(null) } finally { setBusy(false) }
  }

  return <div className="mt-4 space-y-2">
    {device ? <>
      <p className="text-sm">Visible as <strong>{device.name}</strong></p>
      {invite && <p role="status" className="text-sm">{invite.from ? invite.from + " wants to send " : "Receive "}{invite.count} {invite.count === 1 ? "file" : "files"} ({formatFileSize(invite.bytes)}). {invite.relay && "An encrypted internet relay may be used."}</p>}
      <div className="flex gap-2">
        {invite && <Button disabled={busy} onClick={() => void accept()}>Accept transfer</Button>}
        <Button variant="outline" disabled={busy} onClick={() => void stop()}>
          {invite ? "Decline" : "Stop receiving"}
        </Button>
      </div>
    </> : <><NameField {...nickname} /><Button variant="outline" disabled={busy} onClick={() => void ready()}><Radio aria-hidden />Ready to receive</Button></>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>
}
