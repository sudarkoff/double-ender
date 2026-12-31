import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ServerClock } from '../../src/recorder/clock.ts'
import { CLOSED, type ToBrowser, type ToServer } from '../../src/shared/protocol.ts'
import { SessionSocket } from '../../web/lib/socket.ts'

class FakeSocket extends EventTarget {
  readyState = 0
  sent: ToServer[] = []
  constructor(readonly url: string, readonly protocols: string[]) {
    super()
  }
  send(text: string) {
    this.sent.push(JSON.parse(text))
  }
  close(code = 1000) {
    if (this.readyState === 3) return
    this.readyState = 3
    this.dispatchEvent(Object.assign(new Event('close'), { code }))
  }
  open() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
  receive(message: ToBrowser) {
    this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }))
  }
  pings() {
    return this.sent.filter((m) => m.type === 'ping')
  }
  pong() {
    this.receive({ type: 'pong', sentAt: this.pings().at(-1)!.sentAt, serverMs: 5000 })
  }
}

const state = (takeId: string | null, ended = false) =>
  ({ type: 'state', state: { ended, take: takeId && { id: takeId, startedAtMs: 0 } } }) as unknown as ToBrowser

let windowEvents: EventTarget
beforeEach(() => {
  vi.useFakeTimers()
  windowEvents = new EventTarget()
  vi.stubGlobal('addEventListener', windowEvents.addEventListener.bind(windowEvents))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function setup() {
  const sockets: FakeSocket[] = []
  const online: boolean[] = []
  const states: unknown[] = []
  const closed: string[] = []
  const clock = new ServerClock(() => Date.now())
  const socket = new SessionSocket({
    url: 'wss://x.test/ws', secret: 'abc', page: 'page1', clock,
    onState: (s) => states.push(s), onOnline: (o) => online.push(o), onClosed: (why) => closed.push(why),
    make: (url, protocols) => {
      const s = new FakeSocket(url, protocols)
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  const last = () => sockets.at(-1)!
  return { socket, sockets, last, online, states, closed, clock }
}

test('it pings eight times on opening, then every 15 seconds, and sets the clock', async () => {
  const { last, clock, online } = setup()
  expect(last().protocols).toEqual(['double-ender', 'abc', 'page1'])
  last().open()
  expect(online).toEqual([true])
  for (let i = 1; i <= 8; i++) {
    expect(last().pings()).toHaveLength(i)
    last().pong()
    await vi.advanceTimersByTimeAsync(100)
  }
  expect(last().pings()).toHaveLength(8)
  expect(clock.check?.roundTripMs).toBe(0)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(last().pings()).toHaveLength(9)
})

test('it reconnects after 0.5, 1, 2, 4, 5 and 5 seconds, and starts over once open', async () => {
  const { sockets, last } = setup()
  for (const [i, wait] of [500, 1000, 2000, 4000, 5000, 5000].entries()) {
    last().close(1006)
    await vi.advanceTimersByTimeAsync(wait - 1)
    expect(sockets).toHaveLength(i + 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(sockets).toHaveLength(i + 2)
  }
  last().open()
  last().close(1006)
  await vi.advanceTimersByTimeAsync(500)
  expect(sockets).toHaveLength(8)
})

test('coming online reconnects at once', () => {
  const { sockets, last } = setup()
  last().close(1006)
  windowEvents.dispatchEvent(new Event('online'))
  expect(sockets).toHaveLength(2)
  windowEvents.dispatchEvent(new Event('online'))
  expect(sockets).toHaveLength(2)
})

test('a socket that goes quiet is replaced, open or not', async () => {
  const { sockets, last, online } = setup()
  await vi.advanceTimersByTimeAsync(10_500)
  expect(sockets).toHaveLength(2)
  last().open()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(online).toEqual([true, false])
  await vi.advanceTimersByTimeAsync(500)
  expect(sockets).toHaveLength(3)
})

test('after a reconnect it repeats what the server must know', async () => {
  const { socket, last } = setup()
  socket.setReady(true, false)
  socket.setTrouble('stall')
  socket.reportSeq('a', 1)
  last().open()
  socket.reportSeq('a', 2)
  socket.reportSeq('b', 0)
  last().close(1006)
  await vi.advanceTimersByTimeAsync(500)
  last().open()
  expect(last().sent.filter((m) => m.type !== 'ping')).toEqual([
    { type: 'ready', ready: true, headphones: false },
    { type: 'trouble', trouble: 'stall' },
    { type: 'seq', trackId: 'a', seq: 2 },
    { type: 'seq', trackId: 'b', seq: 0 },
  ])
})

test('Stop pressed offline is sent later, Record is not', async () => {
  const { socket, last } = setup()
  socket.command('start')
  socket.command('stop')
  last().open()
  last().receive(state('t1'))
  const commands = () => last().sent.filter((m) => ['start', 'stop'].includes(m.type)).map((m) => m.type)
  expect(commands()).toEqual(['stop'])
  last().receive(state(null))
  socket.command('start')
  expect(commands()).toEqual(['stop', 'start'])
  last().close(1006)
  await vi.advanceTimersByTimeAsync(500)
  last().open()
  last().receive(state(null))
  expect(commands()).toEqual([])
})

test('Stop pressed on a line that is already dead is sent again, until the take is over', async () => {
  const { socket, last } = setup()
  const stops = () => last().sent.filter((m) => m.type === 'stop').length
  last().open()
  last().receive(state('t1'))
  socket.command('stop')
  expect(stops()).toBe(1)
  // A state sent before Stop arrived there.
  last().receive(state('t1'))
  expect(stops()).toBe(1)
  // Nothing answers, so within 10 seconds the line is replaced.
  await vi.advanceTimersByTimeAsync(10_500)
  last().open()
  last().receive(state('t1'))
  expect(stops()).toBe(1)
  last().receive(state(null))
  last().close(1006)
  await vi.advanceTimersByTimeAsync(500)
  last().open()
  last().receive(state('t2'))
  expect(stops()).toBe(0)
})

test('a kept Stop leaves a later take alone, and End is kept until the call is over', async () => {
  const { socket, last } = setup()
  const reconnect = async () => {
    last().close(1006)
    await vi.advanceTimersByTimeAsync(500)
    last().open()
  }
  const sent = () => last().sent.filter((m) => m.type === 'stop' || m.type === 'end').map((m) => m.type)
  last().open()
  last().receive(state('t1'))
  socket.command('stop')
  await reconnect()
  last().receive(state('t2'))
  expect(sent()).toEqual([])
  socket.command('end')
  await reconnect()
  last().receive(state(null))
  expect(sent()).toEqual(['end'])
  last().receive(state(null, true))
  await reconnect()
  last().receive(state(null))
  expect(sent()).toEqual([])
})

test.each([
  [CLOSED.takenOver, 'taken-over'], [CLOSED.refused, 'refused'], [CLOSED.deleted, 'deleted'],
])('close code %i is final', async (code, why) => {
  const { sockets, last, closed } = setup()
  last().open()
  last().close(code)
  await vi.advanceTimersByTimeAsync(60_000)
  windowEvents.dispatchEvent(new Event('online'))
  expect(closed).toEqual([why])
  expect(sockets).toHaveLength(1)
})

test('states are passed on, and close() is quiet and final', async () => {
  const { socket, sockets, last, states, closed } = setup()
  last().open()
  last().receive({ type: 'state', state: { title: 'x' } as never })
  expect(states).toEqual([{ title: 'x' }])
  socket.close()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(closed).toEqual([])
  expect(sockets).toHaveLength(1)
})
