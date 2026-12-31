import '@fontsource-variable/schibsted-grotesk'
import './style.css'
import type { Person, SessionState, Summary } from '../src/shared/protocol.ts'
import { Call, isSupported } from './lib/call.ts'
import { describePerson, describeSession, joinNames, minutesText, mustSignIn } from './lib/describe.ts'
import { findMembership, type Membership, saveMembership } from './lib/membership.ts'
import { clockText, TimeLeft } from './lib/progress.ts'
import { callNotice, keyed, notRecording, otherTile, peopleKey, playOthers, saveCopies, selfTile, setupScreen, unsupported } from './lib/screens.ts'
import { action, h, message, progressBar, type Screen, setText, Stage } from './lib/ui.ts'

interface Invite {
  participantId: string
  name: string
  token: string
}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, text: string) {
    super(text)
    this.status = status
  }
}

const stage = new Stage()
/** Cloudflare Access no longer knows this browser. */
let isSignedOut = false
/** Asks at once, until a session decides when. */
let onSignedOut = () => signInAgain()
const signInAgain = () => stage.show('signed-out', () =>
  message('calm', 'Sign in again', 'Your sign-in has run out.', h('div', {}, action('Sign in', 'main', () => location.reload(), console.error))))

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(`/host/api/sessions${path}`, {
    method,
    // Access answers with a redirect to its sign-in page, which only a page load can follow.
    redirect: 'manual',
    headers: { Authorization: `Bearer ${localStorage.getItem('hostToken') ?? ''}` },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  if (response.type === 'opaqueredirect') {
    isSignedOut = true
    onSignedOut()
    throw new Error('Signed out')
  }
  if (!response.ok) throw new HttpError(response.status, await response.text())
  return response.json() as Promise<T>
}

// The server keeps only a hash of each link, so this browser remembers them.
const linkKey = (participantId: string) => `link:${participantId}`
const saveLink = (participantId: string, token: string) => localStorage.setItem(linkKey(participantId), `${location.origin}/guest/${token}`)

/** Whether the link that this browser remembers is still the guest's link. */
async function hasLink({ id, link }: Person): Promise<boolean> {
  const token = localStorage.getItem(linkKey(id))?.split('.').pop()
  if (!token || !link) return false
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('').startsWith(link)
}

/** Copies a guest's link. If they were removed, or it was made on another computer, a new one replaces it. */
async function copyLink(sessionId: string, person: Person): Promise<void> {
  if (!(await hasLink(person)))
    saveLink(person.id, (await api<{ token: string }>(`/${sessionId}/invites/${person.id}`, 'POST')).token)
  await navigator.clipboard.writeText(localStorage.getItem(linkKey(person.id))!)
}

function showCopied(button: HTMLButtonElement, text: string): void {
  setText(button, 'Copied')
  setTimeout(() => setText(button, text), 2000)
}

const field = (text: string, input: HTMLInputElement) => h('label', { className: 'field' }, h('span', {}, text), input)

/** Asks for the host's token. Cloudflare Access will take its place. */
function askForToken(): void {
  const input = h('input', { type: 'password', name: 'token', required: true })
  const form = h('form', { className: 'stack' }, field('Host token', input), h('div', {}, h('button', { className: 'main' }, 'Sign in')))
  form.onsubmit = (event) => {
    event.preventDefault()
    localStorage.setItem('hostToken', input.value.trim())
    location.reload()
  }
  const wrong = localStorage.getItem('hostToken') ? 'That token wasn’t accepted.' : 'Paste your host token to go on.'
  stage.show('token', () => message('calm', 'Sign in', wrong, form))
}

function sessionList(sessions: Summary[]): Screen {
  const rows = sessions.map((s) => {
    const { text, tone } = describeSession(s)
    return h('li', {},
      h('a', { href: `/host/${s.sessionId}` }, s.title),
      h('time', {}, new Date(s.createdAtMs).toLocaleDateString('en', { month: 'long', day: 'numeric' })),
      h('span', { className: 'badge', data: { tone } }, text))
  })
  return {
    tone: 'calm',
    title: 'Sessions',
    element: h('main', {},
      h('div', { className: 'row between' }, h('h1', {}, 'Sessions'),
        action('New session', 'main', () => stage.show('new', newSession), console.error)),
      rows.length ? h('ul', { className: 'sessions' }, ...rows) : h('p', { className: 'lead' }, 'Make a session for your first episode, then send your guest their link.')),
  }
}

function newSession(): Screen {
  const title = h('input', { name: 'title', required: true, maxLength: 200, placeholder: 'Sam, on running a team' })
  const guests = h('input', { name: 'guests', placeholder: 'Sam' })
  const hostName = h('input', { name: 'host', required: true, maxLength: 80, value: localStorage.getItem('hostName') ?? '' })
  const notice = h('p', { className: 'notice', role: 'alert' })
  const create = h('button', { className: 'main' }, 'Create session')
  const form = h('form', { className: 'stack' },
    field('What is it about?', title), field('Who are your guests? Put a comma between names, or leave this empty if everyone is in the room with you', guests), field('Your name, as guests will see it', hostName),
    notice, h('div', {}, create))
  form.onsubmit = async (event) => {
    event.preventDefault()
    create.disabled = true
    try {
      localStorage.setItem('hostName', hostName.value)
      const names = guests.value.split(',').map((name) => name.trim()).filter(Boolean)
      const made = await api<{ sessionId: string; invites: Invite[] }>('', 'POST', { title: title.value, hostName: hostName.value, guests: names })
      for (const { participantId, token } of made.invites) saveLink(participantId, token)
      location.href = `/host/${made.sessionId}`
    } catch (error) {
      console.error(error)
      setText(notice, error instanceof HttpError && error.status === 400
        ? 'Check the names. There can be up to 10 guests, with up to 80 letters each.'
        : 'We can’t reach the server. Check your connection and try again.')
      create.disabled = false
    }
  }
  return { tone: 'calm', title: 'New session', element: h('main', {}, h('h1', {}, 'New session'), form) }
}

async function openSession(sessionId: string): Promise<void> {
  let member = findMembership(sessionId, 'host')
  if (!member) {
    member = { ...(await api<Pick<Membership, 'participantId' | 'secret'>>(`/${sessionId}/join`, 'POST')), sessionId, role: 'host' }
    saveMembership(member)
  }
  const call = await Call.open(() => render())
  onSignedOut = () => render()
  const remaining = new TimeLeft()
  const me = () => call.me
  const guests = () => call.state?.people.filter((p) => p.role === 'guest') ?? []

  /** The buttons that copy the guests' links. */
  function links() {
    const element = h('div', { className: 'row' })
    const show = keyed(element)
    return {
      element,
      update() {
        const invited = guests().filter((g) => g.link)
        show(invited.map((g) => g.id).join(), () => invited.map(({ id, name }) => {
          const text = `Copy ${name}’s link`
          const button: HTMLButtonElement = action(text, 'quiet', async () => {
            // Their link may have changed since the button was made.
            await copyLink(sessionId, guests().find((g) => g.id === id)!)
            showCopied(button, text)
          }, () => setText(button, 'Couldn’t copy. Try again'))
          return button
        }))
      },
    }
  }

  /** One line for each person. */
  function peopleList(canRemove = false) {
    const element = h('ul', { className: 'people' })
    const show = keyed(element)
    /** The guest whose line asks something or says how it went. */
    let special: { id: string; is: 'asking' | 'failed' | 'copied' } | undefined
    const say = (id: string, is?: 'asking' | 'failed' | 'copied') => {
      special = is && { id, is }
      update()
    }

    function buttons(p: Person): HTMLElement[] {
      const is = special?.id === p.id ? special.is : undefined
      const failed = () => say(p.id, 'failed')
      if (is === 'copied') return [h('button', { type: 'button', className: 'quiet', disabled: true }, 'Copied')]
      if (!p.link)
        return [action('Copy a new link', 'quiet', async () => {
          await copyLink(sessionId, p)
          say(p.id, 'copied')
          setTimeout(() => special?.id === p.id && special.is === 'copied' && say(p.id), 2000)
        }, failed)]
      if (is !== 'asking') return [h('button', { type: 'button', className: 'quiet', label: `Remove ${p.name} from the call` }, 'Remove')].map((button) => {
        button.onclick = () => {
          say(p.id, 'asking')
          // The button that was pressed is gone, and this is the harmless one of the two.
          element.querySelector<HTMLButtonElement>('[data-keep]')?.focus()
        }
        return button
      })
      return [
        action(`Remove ${p.name}`, 'quiet', async () => {
          await api(`/${sessionId}/invites/${p.id}`, 'DELETE')
          localStorage.removeItem(linkKey(p.id))
          say(p.id)
        }, failed),
        Object.assign(h('button', { type: 'button', className: 'quiet', data: { keep: '' } }, 'Keep'), { onclick: () => say(p.id) }),
      ]
    }

    function update(): void {
      const { state } = call
      if (!state) return
      const lines = state.people.map((p) => {
        const line = describePerson(p, state)
        const is = canRemove && special?.id === p.id ? special.is : undefined
        if (is === 'asking' && p.link) line.what = `Remove ${p.name}? They leave the call and their link stops working. What they recorded stays.`
        if (is === 'failed') line.what = 'That didn’t work. Try again.'
        return { p, is, ...line }
      })
      show(JSON.stringify(lines.map(({ p, is, what, upload }) => [p.id, p.name, p.link, is, what, upload])), () => lines.map(({ p, what, upload }) =>
        h('li', {}, h('span', { className: 'name' }, p.name), h('span', { className: 'what' }, what), h('span', {}, upload),
          ...(canRemove && p.role === 'guest' ? buttons(p) : []))))
    }
    return { element, update }
  }

  const offline = () => h('p', { className: 'notice', role: 'status' })
  const play = playOthers(call.live)

  function setup(): Screen {
    const stop = action('Stop the recording', 'quiet', () => call.command('stop'), console.error)
    return setupScreen({
      call,
      heading: 'Look and sound OK?',
      button: 'Join',
      extra: stop,
      updateExtra: () => void (stop.hidden = !call.state?.take),
    })
  }

  function ready(): Screen {
    const tiles = h('div', { className: 'tiles' })
    const showTiles = keyed(tiles)
    const [copy, people, notice] = [links(), peopleList(true), offline()]
    const record = h('button', { type: 'button', className: 'main record huge' }, 'Record')
    record.onclick = () => call.command('start')
    const stop = action('Stop', 'main huge', () => call.command('stop'), console.error)
    const problem = notRecording(call)
    const end = action('End the call', 'quiet', () => call.command('end'), console.error)
    return {
      tone: 'calm',
      title: 'Ready to record',
      element: h('main', {},
        h('div', { className: 'row between' }, h('div', { className: 'name' }, call.state?.title ?? ''), h('div', { className: 'row' }, copy.element, end)),
        notice, problem.element, tiles, h('div', { className: 'row' }, people.element, record, stop)),
      update() {
        copy.update()
        people.update()
        showTiles(peopleKey(guests(), call.live), () => [selfTile(me()?.name ?? 'You', call), ...guests().filter((g) => g.connected).map((g) => otherTile(g, call.live))])
        problem.update()
        // A take can run without this computer, for example when its microphone failed.
        stop.hidden = !call.state?.take
        record.hidden = !stop.hidden
        record.disabled = !call.online || !me()?.ready
        setText(notice, callNotice(call, 'You’re offline. We’re reconnecting.'))
      },
    }
  }

  function recording(): Screen {
    const time = h('div', { className: 'time' })
    const tiles = h('div', { className: 'tiles' })
    const showTiles = keyed(tiles)
    const [people, notice] = [peopleList(), offline()]
    const stop = h('button', { type: 'button', className: 'main huge' }, 'Stop')
    stop.onclick = () => {
      stop.disabled = true
      call.command('stop')
      setText(stop, 'Stopping')
    }
    let side = localStorage.getItem('view') === 'side'
    const view = (text: string, isSide: boolean) => {
      const button = h('button', { type: 'button' }, text)
      button.onclick = () => {
        side = isSide
        localStorage.setItem('view', side ? 'side' : 'large')
        render()
      }
      return button
    }
    const names = guests().filter((g) => g.connected)
    const large = view(names.length === 1 ? `${names[0]!.name} large` : 'Guests large', false)
    const beside = view('Side by side', true)
    return {
      tone: 'recording',
      title: 'Recording',
      element: h('main', {},
        h('div', { className: 'row between' }, h('h1', { className: 'live' }, 'Recording'),
          h('div', { className: 'row' }, guests().length > 0 && h('div', { className: 'switch', role: 'group', label: 'View' }, large, beside), time)),
        notice, tiles, h('div', { className: 'row' }, people.element, stop)),
      update() {
        people.update()
        const take = call.state?.take
        if (take) setText(time, clockText(call.clock.now() - take.startedAtMs))
        large.setAttribute('aria-pressed', String(!side))
        beside.setAttribute('aria-pressed', String(side))
        const others = guests().filter((g) => g.connected)
        showTiles(`${side} ${peopleKey(others, call.live)}`, () => {
          const mine = selfTile(me()?.name ?? 'You', call, side || others.length === 0 ? '' : 'corner')
          const theirs = others.map((g) => otherTile(g, call.live))
          return side ? [mine, ...theirs] : [...theirs, mine]
        })
        setText(notice, callNotice(call, 'You’re offline. Everyone is still being recorded, and we’re reconnecting. If you press Stop, it reaches them when you’re back.'))
      },
    }
  }

  function after(): Screen {
    const [heading, text] = [h('h1', { className: 'state' }), h('p', { className: 'lead' })]
    const [copy, notice, failure, stuck] = [links(), offline(), h('p', { className: 'notice', role: 'alert' }), saveCopies(call, 'your editor')]
    const bars = h('div', { className: 'stack' })
    const showBars = keyed(bars)
    const finish = action('Finish with what’s here', 'quiet', () => api(`/${sessionId}/finish`, 'POST'), () => setText(failure, 'That didn’t work. Try again.'))
    return {
      tone: !done() ? 'uploading' : badge() === 'Complete' ? 'done' : 'calm',
      title: done() ? 'All here' : 'Uploading',
      element: h('main', {}, heading, text, notice, failure, stuck.element,
        h('div', { className: 'stack push' }, bars,
          h('div', { className: 'row' }, action('Record another take', 'main', () => call.command('reopen'), console.error), copy.element, finish,
            h('a', { href: '/host' }, 'All sessions')))),
      update() {
        const state = call.state!
        const waiting = state.people.filter((p) => !p.done)
        const names = joinNames(waiting.map((p) => (p.role === 'host' ? 'your computer' : p.name)))
        copy.update()
        stuck.update()
        text.hidden = call.failing.length > 0
        finish.hidden = done()
        setText(heading, done() ? (badge() === 'Complete' ? 'Everything is here' : badge()) : waiting.length ? `Waiting for ${names}` : 'Almost there')
        setText(text, done()
          ? state.takes.length ? `${state.takes.length === 1 ? 'The take is' : 'Every take is'} ready for your editing agent.` : 'The call is over.'
          : waiting.some((p) => p.role === 'guest' && !p.connected && p.link)
            ? 'Someone left before their upload was done. Send them the same link again, to open in the same browser.'
            : 'The uploads are still going. Keep this page open until your own is done.')
        const total = state.people.reduce((sum, p) => sum + p.chunks - p.stored, 0)
        remaining.add(call.clock.local(), total)
        const people = state.people.filter((p) => p.chunks > 0).map((p) => ({ name: p.name, percent: p.done ? 100 : Math.min(99, Math.floor((100 * p.stored) / p.chunks)), done: p.done }))
        const left = minutesText(remaining.minutes()).toLowerCase()
        showBars(JSON.stringify([people, left]), () => people.map(({ name, percent, done }) => {
          const bar = progressBar()
          bar.set(percent, name)
          return h('div', {}, h('div', { className: 'row between' }, h('strong', {}, name), h('span', {}, done ? 'Everything is here' : [`${percent}%`, left].filter(Boolean).join(', '))), bar.element)
        }))
        setText(notice, call.online ? '' : 'You’re offline. We’re reconnecting.')
      },
    }
  }

  const badge = () => describeSession({ ...call.state!, createdAtMs: 0, chunks: 0, stored: 0 }).text
  /** Every take has its manifest. */
  const done = () => call.pending === 0 && isSettled(call.state)

  function render(): void {
    const { state } = call
    play()
    if (call.closed === 'deleted') return stage.show('deleted', () => message('calm', 'This session was deleted', 'Its files are gone.', h('a', { href: '/host' }, 'All sessions')))
    if (call.takeId) return stage.show(`recording ${call.takeId} ${call.media?.id}`, recording)
    if (mustSignIn({ isSignedOut, takeId: call.takeId, pending: call.pending, state })) return signInAgain()
    if (call.closed) return stage.show('elsewhere', () => message('calm', 'You opened this in another window', 'This one has stopped, and the other one goes on.', h('div', {}, action('Use this one instead', 'main', () => location.reload(), console.error))))
    if (!state || call.rejoining) return stage.show('connecting', () => message('calm', 'Connecting', 'If this takes long, check your internet connection.'))
    if (state.ended) return stage.show(`after ${done()}`, after)
    stage.show(call.joined ? `ready ${call.media?.id}` : 'setup', call.joined ? ready : setup)
  }

  call.connect(member)
  render()
}

const isSettled = (state: SessionState | undefined) => state !== undefined && state.takes.every((t) => t.status !== 'waiting')

async function start(): Promise<void> {
  if (!isSupported()) return stage.show('unsupported', () => message('calm', 'Open this in Chrome or Edge', unsupported))
  const sessionId = location.pathname.split('/')[2]
  if (sessionId) return openSession(sessionId)
  const sessions = await api<Summary[]>('')
  stage.show('sessions', () => sessionList(sessions))
}

start().catch((error) => {
  console.error(error)
  if (isSignedOut) return signInAgain()
  if (error instanceof HttpError && error.status === 401) return askForToken()
  if (error instanceof HttpError && [404, 410].includes(error.status))
    return stage.show('missing', () => message('calm', 'This session doesn’t exist', 'It may have been deleted.', h('a', { href: '/host' }, 'All sessions')))
  stage.show('failed', () => message('calm', 'We can’t reach the server', 'Check your internet connection and reload this page.'))
})
