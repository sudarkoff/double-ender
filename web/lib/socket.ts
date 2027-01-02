import type { ServerClock } from '../../src/recorder/index.ts'
import { CLOSED, type Command, type Found, PROTOCOL, type SessionState, type ToBrowser, type ToServer, type Trouble } from '../../src/shared/protocol.ts'

const WAITS_MS = [500, 1000, 2000, 4000, 5000]
const FIRST_PINGS = 8
const PING_GAP_MS = 100
const PING_EVERY_MS = 15_000
const QUIET_MS = 10_000

export type ClosedReason = 'taken-over' | 'deleted' | 'refused'
const FINAL: Record<number, ClosedReason> = {
  [CLOSED.takenOver]: 'taken-over',
  [CLOSED.deleted]: 'deleted',
  [CLOSED.refused]: 'refused',
}

interface Options {
  url: string
  secret: string
  /** Different for every page load, so that the server can tell an old page from a new one. */
  page: string
  clock: ServerClock
  onState(state: SessionState): void
  onOnline(online: boolean): void
  /** The server won't have this browser back. */
  onClosed(why: ClosedReason): void
  make?: (url: string, protocols: string[]) => WebSocket
}

/** The line to the session. It reconnects by itself and then repeats what the server must know. */
export class SessionSocket {
  readonly #o: Options
  #socket: WebSocket | undefined
  #open = false
  #done = false
  #failures = 0
  #pings = 0
  #retry: ReturnType<typeof setTimeout> | undefined
  #nextPing: ReturnType<typeof setTimeout> | undefined
  #quiet: ReturnType<typeof setTimeout> | undefined
  #ready: ToServer | undefined
  #trouble: Trouble | null = null
  readonly #seqs = new Map<string, number>()
  /** What was found in each track, which takes were looked at in full, and what the host can live with. */
  readonly #checks = new Map<string, ToServer>()
  #state: SessionState | undefined
  /** Stop or End, until a state shows that it worked. */
  #waiting: { type: 'stop' | 'end'; takeId: string | undefined; sent: boolean } | undefined

  constructor(options: Options) {
    this.#o = options
    globalThis.addEventListener?.('online', () => {
      if (this.#retry) this.#connect()
    })
    this.#connect()
  }

  setReady(ready: boolean, headphones: boolean): void {
    this.#ready = { type: 'ready', ready, headphones }
    this.#send(this.#ready)
  }

  setTrouble(trouble: Trouble | null): void {
    if (trouble === this.#trouble) return
    this.#trouble = trouble
    this.#send({ type: 'trouble', trouble })
  }

  reportSeq(trackId: string, seq: number): void {
    this.#seqs.set(trackId, seq)
    this.#send({ type: 'seq', trackId, seq })
  }

  reportFound(takeId: string, trackId: string, found: Found[]): void {
    this.#sendCheck(trackId, { type: 'found', takeId, trackId, found })
  }

  /** Once for each take. */
  reportChecked(takeId: string): void {
    if (!this.#checks.has(takeId)) this.#sendCheck(takeId, { type: 'checked', takeId })
  }

  #sendCheck(key: string, message: ToServer): void {
    this.#checks.delete(key)
    this.#checks.set(key, message)
    this.#send(message)
  }

  /** The host has heard this moment and can live with it. */
  reportFine(moment: string): void {
    this.#sendCheck(moment, { type: 'fine', moment })
  }

  /** Stop and End are repeated until they have worked. A late Record would surprise everyone. */
  command(type: Command): void {
    const sent = this.#send({ type })
    this.#waiting = type === 'stop' || type === 'end' ? { type, takeId: this.#state?.take?.id, sent } : undefined
    // If the line is dead, this finds out soon.
    if (this.#waiting && sent) this.#ping()
  }

  #repeatWaiting({ take, ended }: SessionState): void {
    const waiting = this.#waiting
    if (!waiting) return
    const { type, takeId } = waiting
    if (type === 'end' ? ended : !take || (takeId !== undefined && take.id !== takeId)) this.#waiting = undefined
    else if (!waiting.sent) waiting.sent = this.#send({ type })
  }

  close(): void {
    this.#done = true
    this.#drop()
  }

  #send(message: ToServer): boolean {
    if (this.#open) this.#socket?.send(JSON.stringify(message))
    return this.#open
  }

  #connect(): void {
    this.#drop()
    if (this.#done) return
    const make = this.#o.make ?? ((url, protocols) => new WebSocket(url, protocols))
    const socket = make(this.#o.url, [PROTOCOL, this.#o.secret, this.#o.page])
    this.#socket = socket
    const ifCurrent = <E extends Event>(handle: (event: E) => void) => (event: Event) => {
      if (this.#socket === socket) handle(event as E)
    }
    socket.addEventListener('open', ifCurrent(() => this.#opened()))
    socket.addEventListener('message', ifCurrent<MessageEvent<string>>((e) => this.#received(JSON.parse(e.data))))
    socket.addEventListener('close', ifCurrent<CloseEvent>((e) => this.#closed(e.code)))
    this.#expectAnswer()
  }

  /** Forgets the current socket, whatever state it is in. */
  #drop(): void {
    for (const timer of [this.#retry, this.#nextPing, this.#quiet]) clearTimeout(timer)
    this.#retry = this.#nextPing = this.#quiet = undefined
    const socket = this.#socket
    this.#socket = undefined
    if (this.#open) {
      this.#open = false
      this.#o.onOnline(false)
    }
    socket?.close()
  }

  #opened(): void {
    this.#open = true
    this.#failures = 0
    this.#pings = 0
    this.#o.onOnline(true)
    if (this.#ready) this.#send(this.#ready)
    if (this.#trouble) this.#send({ type: 'trouble', trouble: this.#trouble })
    for (const [trackId, seq] of this.#seqs) this.#send({ type: 'seq', trackId, seq })
    for (const message of this.#checks.values()) this.#send(message)
    // The first state shows whether it is still needed.
    if (this.#waiting) this.#waiting.sent = false
    this.#ping()
  }

  #ping(): void {
    this.#pings++
    this.#send({ type: 'ping', sentAt: this.#o.clock.local() })
    this.#expectAnswer()
  }

  #expectAnswer(): void {
    clearTimeout(this.#quiet)
    this.#quiet = setTimeout(() => this.#closed(0), QUIET_MS)
  }

  #received(message: ToBrowser): void {
    if (message.type === 'state') {
      this.#state = message.state
      this.#repeatWaiting(message.state)
      this.#o.onState(message.state)
    }
    if (message.type !== 'pong') return
    this.#o.clock.sample(message.sentAt, message.serverMs, this.#o.clock.local())
    clearTimeout(this.#quiet)
    clearTimeout(this.#nextPing)
    this.#nextPing = setTimeout(() => this.#ping(), this.#pings < FIRST_PINGS ? PING_GAP_MS : PING_EVERY_MS)
  }

  #closed(code: number): void {
    this.#drop()
    const why = FINAL[code]
    if (why) {
      this.#done = true
      return this.#o.onClosed(why)
    }
    const wait = WAITS_MS[Math.min(this.#failures++, WAITS_MS.length - 1)]
    this.#retry = setTimeout(() => this.#connect(), wait)
  }
}
