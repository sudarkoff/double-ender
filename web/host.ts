import '@fontsource-variable/schibsted-grotesk'
import './style.css'
import { type ClipTrack, MAX_GUESTS, type Moment, type Person, type PersonStats, type SessionState, type Summary } from '../src/shared/protocol.ts'
import { isSupported } from './lib/browser.ts'
import { bandFor, canPlay, momentText } from './lib/band.ts'
import { Call } from './lib/call.ts'
import { type ClipSource, loadClip, NotHereYet, playClip } from './lib/clip.ts'
import { describePerson, describeSession, joinNames, lengthText, minutesText, mustSignIn, opensOnLinks, pictureText, sessionDate, sizeText, takeLength, takeStatus, timeText, totalLength, TROUBLES } from './lib/describe.ts'
import { findMembership, type Membership, saveMembership } from './lib/membership.ts'
import { clockText, TimeLeft } from './lib/progress.ts'
import { callNotice, keyed, notRecording, otherTile, peopleKey, playOthers, saveCopies, selfTile, setupScreen, takeScreen, unsupported } from './lib/screens.ts'
import { watchSpeaker } from './lib/speaker.ts'
import { action, asIcon, h, message, progressBar, type Screen, setText, Stage } from './lib/ui.ts'
import { struggling, Warnings, warningText } from './lib/warnings.ts'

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

/** A clip for everyone starts this long before the moment. */
const LEAD_MS = 10_000
/** Nobody needs to hear more of it. */
const CLIP_MS = 20_000
/** The check after Stop is only mentioned if it takes longer. */
const BUSY_MS = 2000
/** Nobody waits any longer for it. */
const LATE_MS = 60_000

const stage = new Stage()
/** Cloudflare Access no longer knows this browser. */
let isSignedOut = false
/** Asks at once, until a session decides when. */
let onSignedOut = () => signInAgain()
const signInAgain = () => stage.show('signed-out', () =>
  message('calm', 'Sign in again', 'Your sign-in has run out.', h('div', {}, action('Sign in', 'main', () => location.reload(), console.error))))

async function request(path: string, method = 'GET', body?: unknown): Promise<Response> {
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
  return response
}

const api = async <T>(path: string, method?: string, body?: unknown) => (await request(path, method, body)).json() as Promise<T>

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

/** Safari only lets a page copy right after a click, so the text comes later. */
const copyText = (text: Promise<string>) =>
  navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })])

/** Copies a guest's link. If they were removed, or it was made on another computer, a new one replaces it. */
async function copyLink(sessionId: string, person: Person): Promise<void> {
  await copyText((async () => {
    if (!(await hasLink(person)))
      saveLink(person.id, (await api<{ token: string }>(`/${sessionId}/invites/${person.id}`, 'POST')).token)
    return localStorage.getItem(linkKey(person.id))!
  })())
}

function showCopied(button: HTMLButtonElement, text: string): void {
  setText(button, 'Copied')
  setTimeout(() => setText(button, text), 2000)
}

/** A line to type a name in. Nothing typed, or Escape, closes it. */
function nameForm(o: { label: string; value: string; maxLength: number; save: string; onSave: (name: string) => Promise<void>; onClose: () => void }): HTMLElement {
  const input = h('input', { value: o.value, maxLength: o.maxLength, required: true, label: o.label })
  const save = h('button', { className: 'quiet' }, o.save)
  const cancel = h('button', { type: 'button', className: 'quiet' }, 'Cancel')
  cancel.onclick = o.onClose
  const form = h('form', { className: 'rename' }, input, save, cancel)
  form.onkeydown = (event) => {
    if (event.key === 'Escape') o.onClose()
  }
  form.onsubmit = async (event) => {
    event.preventDefault()
    const name = input.value.trim()
    if (!name || name === o.value) return o.onClose()
    save.disabled = true
    await o.onSave(name)
    save.disabled = false
  }
  return form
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

/** The button that deletes a session without takes. It asks first. */
function deleteButton(s: Summary, onDeleted: () => void): HTMLElement {
  const element = h('div', { className: 'tools' })
  const remove = h('button', { type: 'button', className: 'quiet' })
  const notice = h('span', { role: 'alert' })
  const close = (text = '') => {
    setText(notice, text)
    element.classList.remove('asking')
    element.replaceChildren(notice, remove)
    remove.focus()
  }
  element.append(notice, remove)
  if (s.takes.length > 0) {
    asIcon(remove, 'remove', 'Can’t delete: this session has takes').disabled = true
    return element
  }
  asIcon(remove, 'remove', `Delete ${s.title}`).onclick = () => {
    // The harmless one of the two takes the place of the button that was pressed.
    const keep = Object.assign(h('button', { type: 'button', className: 'quiet' }, 'Keep'), { onclick: () => close() })
    element.classList.add('asking')
    element.replaceChildren(h('span', {}, 'Delete it? Its links stop working.'), action('Delete', 'quiet', async () => {
      await api(`/${s.sessionId}?only=empty`, 'DELETE')
      onDeleted()
    }, (error) => close(error instanceof HttpError && error.status === 409 ? 'It has a take now, so it stays.' : 'That didn’t work. Try again.')), keep)
    keep.focus()
  }
  return element
}

function sessionList(sessions: Summary[]): Screen {
  const empty = h('p', { className: 'lead', hidden: sessions.length > 0 }, 'Make a session for your first episode, then send your guest their link.')
  const create = action('New session', 'main', () => stage.show('new', newSession), console.error)
  const rows = sessions.map((s) => {
    const { text, tone } = describeSession(s)
    const row: HTMLElement = h('li', {},
      h('a', { href: `/host/${s.sessionId}` }, s.title),
      h('time', {}, sessionDate(s)),
      h('span', { className: 'length' }, s.takes.length > 0 && lengthText(totalLength(s.takes))),
      h('span', { className: 'badge', data: { tone } }, text),
      deleteButton(s, () => {
        const next = row.nextElementSibling ?? row.previousElementSibling
        row.remove()
        empty.hidden = next !== null
        ;(next?.querySelector('a') ?? create).focus()
      }))
    return row
  })
  return {
    tone: 'calm',
    title: 'Sessions',
    element: h('main', {},
      h('div', { className: 'row between' }, h('h1', {}, 'Sessions'),
        create),
      h('ul', { className: 'sessions' }, ...rows), empty),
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
        ? `Check the names. There can be up to ${MAX_GUESTS} guests, with up to 80 letters each.`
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
  const warnings = new Warnings()
  const me = () => call.me
  const guests = () => call.state?.people.filter((p) => p.role === 'guest') ?? []

  /** The camera and microphone come next. Until then the page is for sending the links. */
  let isSettingUp = false
  const allSessions = () => h('a', { className: 'name', href: '/host' }, 'All sessions')

  /** What the session is called, with a button to change it. */
  function sessionTitle(tag: 'h1' | 'div') {
    const text = h(tag, { className: tag === 'h1' ? '' : 'name' })
    const notice = h('span', { role: 'alert' })
    const rename = asIcon(h('button', { type: 'button', className: 'quiet' }), 'rename', 'Rename the session')
    const element = h('div', { className: 'row title' }, text, rename, notice)
    const close = () => {
      element.replaceChildren(text, rename, notice)
      rename.focus()
    }
    rename.onclick = () => {
      setText(notice, '')
      element.replaceChildren(nameForm({
        label: 'New name for the session', value: call.state!.title, maxLength: 200, save: 'Save', onClose: close,
        async onSave(title) {
          try {
            await api(`/${sessionId}`, 'PUT', { title })
          } catch (error) {
            console.error(error)
            setText(notice, 'That didn’t work. Try again.')
          }
          close()
        },
      }))
      element.querySelector('input')!.select()
    }
    return { element, update: () => setText(text, call.state!.title) }
  }

  /** The page a session opens on. The camera is off. */
  function invites(): Screen {
    const [title, people, notice] = [sessionTitle('h1'), peopleList(true), offline()]
    return {
      tone: 'calm',
      title: 'Invites',
      element: h('main', {},
        h('div', { className: 'row between' }, title.element, allSessions()),
        h('p', { className: 'lead' }, 'Send each guest their link. It works until the session ends.'),
        notice, people.element,
        h('div', { className: 'row' }, action('Set up camera and mic', 'main', () => {
          isSettingUp = true
          render()
        }, console.error), h('span', {}, 'When you’re ready to record'))),
      update() {
        title.update()
        people.update()
        setText(notice, call.online ? '' : 'You’re offline. We’re reconnecting.')
      },
    }
  }

  /** The buttons that copy the guests' links. */
  function links() {
    const element = h('div', { className: 'row' })
    const show = keyed(element)
    return {
      element,
      update() {
        const invited = guests().filter((g) => g.link)
        show(invited.map((g) => g.id + g.name).join(), () => invited.map(({ id, name }) => {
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

  /** Which links this browser has, by the link's first letters. Finding out takes a moment. */
  let known = new Map<string, boolean>()
  function isElsewhere(p: Person): boolean {
    if (!p.link) return false
    const { link } = p
    if (!known.has(link)) {
      const now = known.set(link, true)
      void hasLink(p).then((isHere) => {
        now.set(link, isHere)
        if (!isHere) render()
      }, console.error)
    }
    return !known.get(link)
  }
  /** The links that were copied here, which now have to be sent. */
  const copied = new Set<string>()

  /** One line for each person, and one to add another guest. With the invites, it is only about the guests and their links. */
  function peopleList(isInvites = false) {
    const list = h('ul', { className: `people${isInvites ? ' links' : ''}` })
    const show = keyed(list)
    const adder = h('div', { className: 'adder' })
    const element = h('div', { className: 'guests' }, list, adder)
    type Special = 'asking' | 'failed' | 'copied' | 'not copied' | 'renaming' | 'recorded'
    /** The person whose line asks something or says how it went. */
    let special: { id: string; is: Special } | undefined
    const say = (id: string, is?: Special) => {
      special = is && { id, is }
      update()
    }
    const isFull = () => guests().filter((g) => g.link).length >= MAX_GUESTS
    /** Moves to this button, unless the host is busy elsewhere. Lines are made anew when they change. */
    const focus = (at: string) => {
      if (document.activeElement === document.body || element.contains(document.activeElement)) element.querySelector<HTMLElement>(`[data-at="${at}"]`)?.focus()
    }

    /** The line of someone who is getting another name. */
    function renaming(p: Person): HTMLElement {
      /** Closes it, unless another one was opened in the meantime. */
      const close = (is?: Special) => {
        if (special?.id !== p.id || special.is !== 'renaming') return
        say(p.id, is)
        element.querySelector<HTMLElement>(`[data-at="${p.id} rename"]`)?.focus()
      }
      return h('li', {}, nameForm({
        label: `New name for ${p.name}`, value: p.name, maxLength: 80, save: 'Save', onClose: () => close(),
        async onSave(name) {
          try {
            await api(`/${sessionId}/people/${p.id}`, 'PUT', { name })
            close()
          } catch (error) {
            console.error(error)
            close(error instanceof HttpError && error.status === 409 ? 'recorded' : 'failed')
          }
        },
      }))
    }

    function copyButton(p: Person): HTMLButtonElement {
      const at = { at: `${p.id} copy` }
      if (special?.id === p.id && special.is === 'copied') return asIcon(h('button', { type: 'button', className: 'quiet', data: at }), 'done', 'Copied')
      const button = action('', 'quiet', async () => {
        // Their link may have changed since the button was made.
        await copyLink(sessionId, guests().find((g) => g.id === p.id)!)
        justCopied(p.id)
      }, () => say(p.id, 'not copied'))
      Object.assign(button.dataset, at)
      if (p.role === 'host') return off(button, 'link', 'Hosts don’t need a link')
      if (!p.link && isFull()) return off(button, 'link', `There can be up to ${MAX_GUESTS} guests`)
      return asIcon(button, 'link', !p.link || isElsewhere(p) ? `Copy a new link for ${p.name}` : `Copy ${p.name}’s link`)
    }

    /** It stays in its place, and says why it can't be used. */
    const off = (button: HTMLButtonElement, icon: Parameters<typeof asIcon>[1], why: string) => Object.assign(asIcon(button, icon, why), { disabled: true })

    function justCopied(id: string): void {
      known = new Map()
      copied.add(id)
      say(id, 'copied')
      focus(`${id} copy`)
      setTimeout(() => special?.id === id && special.is === 'copied' && say(id), 2000)
    }

    function buttons(p: Person): HTMLButtonElement[] {
      const is = special?.id === p.id ? special.is : undefined
      if (is === 'asking' && p.link && !p.recorded) return [
        action(`Remove ${p.name}`, 'quiet', async () => {
          await api(`/${sessionId}/invites/${p.id}`, 'DELETE')
          localStorage.removeItem(linkKey(p.id))
          copied.delete(p.id)
          say(p.id)
        }, () => say(p.id, 'failed')),
        Object.assign(h('button', { type: 'button', className: 'quiet', data: { at: `${p.id} keep` } }, 'Keep'), {
          onclick: () => {
            say(p.id)
            focus(`${p.id} remove`)
          },
        }),
      ]
      const rename = h('button', { type: 'button', className: 'quiet', data: { at: `${p.id} rename` } })
      rename.onclick = () => {
        say(p.id, 'renaming')
        list.querySelector('input')?.select()
      }
      const remove = h('button', { type: 'button', className: 'quiet', data: { at: `${p.id} remove` } })
      remove.onclick = () => {
        say(p.id, 'asking')
        // The button that was pressed is gone, and this is the harmless one of the two.
        focus(`${p.id} keep`)
      }
      const isRemoved = p.role === 'guest' && !p.link
      // The files carry the names of everyone who was recorded, so those people stay as they are.
      const why = p.recorded ? `${p.name} is already in a take` : isRemoved ? `${p.name} was removed` : ''
      // The same three in the same places on every line, so that the hand learns where they are.
      return [
        copyButton(p),
        why ? off(rename, 'rename', `Can’t rename: ${why}`) : asIcon(rename, 'rename', `Rename ${p.name}`),
        p.role === 'host' ? off(remove, 'remove', 'Hosts can’t be removed')
          : why ? off(remove, 'remove', `Can’t remove: ${why}`) : asIcon(remove, 'remove', `Remove ${p.name} from the call`),
      ]
    }

    /** The button that adds a guest turns into a line for their name. */
    const add = h('button', { type: 'button', className: 'quiet' }, 'Add a guest')
    const problem = h('span', { role: 'alert' })
    const closeAdder = (text = '') => {
      setText(problem, text)
      adder.replaceChildren(add, problem)
      update()
    }
    add.onclick = () => {
      adder.replaceChildren(nameForm({
        label: 'Name of the new guest', value: '', maxLength: 80, save: 'Add and copy link',
        onClose() {
          closeAdder()
          add.focus()
        },
        async onSave(name) {
          const made = api<{ participantId: string; token: string }>(`/${sessionId}/invites`, 'POST', { name }).then(({ participantId, token }) => {
            saveLink(participantId, token)
            return participantId
          })
          const copying = copyText(made.then((id) => localStorage.getItem(linkKey(id))!)).then(() => true, (error: unknown) => {
            console.error(error)
            return false
          })
          let id: string
          try {
            id = await made
          } catch (error) {
            console.error(error)
            return closeAdder(error instanceof HttpError && error.status === 409 ? `There can be up to ${MAX_GUESTS} guests.` : 'That didn’t work. Try again.')
          }
          const isCopied = await copying
          // The list may have looked for the link before it was saved.
          known = new Map()
          closeAdder()
          if (isCopied) justCopied(id)
          else say(id, 'not copied')
        },
      }))
      adder.querySelector('input')!.focus()
    }
    adder.append(add, problem)

    function update(): void {
      const { state } = call
      if (!state) return
      add.hidden = isFull()
      const lines = (isInvites ? guests() : state.people).map((p) => {
        const line = describePerson(p, state)
        const is = special?.id === p.id ? special.is : undefined
        if (copied.has(p.id) && p.link && !p.joined) line.what = `Link copied. Send it to ${p.name}`
        if (p.link && !p.connected && isElsewhere(p)) line.what += '. This computer doesn’t have their link. A new one replaces it.'
        if (is === 'asking' && p.link && !p.recorded) line.what = `Remove ${p.name}? ${p.joined ? 'They leave the call and their' : 'Their'} link stops working.`
        if (is === 'copied' && p.joined) line.what = 'Link copied'
        if (is === 'failed') line.what = 'That didn’t work. Try again.'
        if (is === 'not copied') line.what = 'The link couldn’t be copied. Try again.'
        if (is === 'recorded') line.what = 'Names can’t change while someone is being recorded.'
        return { p, is, ...line, buttons: buttons(p) }
      })
      // While the host types a name, the list only changes when somebody is added, so that the typing isn't lost.
      const key = special?.is === 'renaming' ? `renaming ${special.id} ${lines.map(({ p }) => p.id)}`
        : JSON.stringify(lines.map(({ p, is, what, upload, buttons }) => [p.id, p.name, p.link, is, what, upload, buttons.map((b) => [b.textContent, b.title, b.disabled])]))
      const active = document.activeElement
      const at = active instanceof HTMLElement && list.contains(active) ? active.dataset.at : undefined
      show(key, () => lines.map(({ p, is, what, upload, buttons }) =>
        is === 'renaming' ? renaming(p) : h('li', {}, h('span', { className: 'name' }, p.name), h('span', { className: 'what' }, what), h('span', {}, upload), h('div', { className: 'tools' }, ...buttons))))
      if (at && !list.contains(document.activeElement)) focus(at)
    }
    return { element, update }
  }

  const offline = () => h('p', { className: 'notice', role: 'status' })
  const play = playOthers(call.live)

  function micCheck(): Screen {
    const stop = action('Stop the recording', 'quiet', () => call.command('stop'), console.error)
    const back = action('Back to Invites', 'link name', () => {
      isSettingUp = false
      call.backToSetup()
    }, console.error)
    return setupScreen({
      call,
      top: h('div', { className: 'row between' }, h('div', { className: 'name' }, call.state!.title), back),
      title: 'Mic check',
      heading: 'Look and sound OK?',
      canBeTwo: true,
      button: 'Join',
      extra: stop,
      updateExtra() {
        stop.hidden = !call.state?.take
        back.hidden = !opensOnLinks(call.state!)
      },
    })
  }

  /** How long each person's upload still takes. */
  const uploads = new Map<string, TimeLeft>()
  const minutesLeft = (p: Person) => {
    const left = uploads.get(p.id) ?? new TimeLeft()
    uploads.set(p.id, left)
    left.add(call.clock.local(), p.chunks - p.stored)
    return left.minutes()
  }

  const sound: ClipSource = {
    tracks: async (from, to) => (await api<{ tracks: ClipTrack[] }>(`/${sessionId}/clip?from=${Math.round(from)}&to=${Math.round(to)}`)).tracks,
    piece: async (trackId, seq) => (await request(`/${sessionId}/pieces/${trackId}?seq=${seq}`)).arrayBuffer(),
  }

  /** Says after a take whether anyone can leave, and plays what needs the host's ears. */
  function band() {
    const element = h('section', { className: 'band', role: 'status' })
    const show = keyed(element)
    /** The clip that plays, is loading, or couldn't be had. */
    let clip: { id: string; everyone: boolean; is: 'loading' | 'playing' | 'late' | 'failed' } | undefined
    let stopClip = () => {}
    let busySinceMs: number | undefined
    /** Counts up, so that a clip that loads too late is told from the one that is wanted. */
    let turn = 0
    const say = (is?: typeof clip) => {
      clip = is
      render()
    }
    const stop = () => {
      turn++
      stopClip()
      stopClip = () => {}
      clip = undefined
    }
    async function play(m: Moment, everyone: boolean): Promise<void> {
      stop()
      const mine = turn
      say({ id: m.id, everyone, is: 'loading' })
      try {
        // For everyone it starts with the question, so that they know where they are.
        const from = Math.max(m.startMs - (everyone ? LEAD_MS : 1000), call.state?.takes.at(-1)?.startedAtMs ?? 0)
        const to = Math.min(m.endMs, m.startMs + CLIP_MS) + 1000
        const buffer = await loadClip(sound, from, to, everyone ? undefined : m.participantId)
        if (mine !== turn) return
        const microphone = call.media?.getAudioTracks()[0]
        stopClip = playClip(buffer, () => mine === turn && say(), everyone && microphone ? { call: call.live, microphone } : undefined)
        say({ id: m.id, everyone, is: 'playing' })
      } catch (error) {
        console.error(error)
        if (mine === turn) say({ id: m.id, everyone, is: error instanceof NotHereYet ? 'late' : 'failed' })
      }
    }
    function player(m: Moment, everyone: boolean): HTMLElement {
      const is = clip?.id === m.id && clip.everyone === everyone ? clip.is : undefined
      const text = is === 'playing' ? 'Stop' : is === 'loading' ? 'Loading' : is === 'late' ? 'Not uploaded yet. Try again' : is === 'failed' ? 'Couldn’t play. Try again' : everyone ? 'Play for everyone' : 'Play'
      const button = h('button', { type: 'button', className: 'quiet' }, text)
      button.onclick = () => {
        if (is !== 'playing') return void play(m, everyone)
        stop()
        render()
      }
      return button
    }
    return {
      element,
      stop,
      /** Returns whether the button that ends the call is in the band. */
      update(): boolean {
        const state = call.state!
        let now = bandFor(state, minutesLeft)
        busySinceMs = now?.tone === 'busy' ? (busySinceMs ?? performance.now()) : undefined
        // Their page may be an old one that never says so.
        if (busySinceMs !== undefined && performance.now() - busySinceMs > LATE_MS) now = bandFor(state, minutesLeft, true)
        // It is mostly over before anyone could read it.
        element.hidden = !now || (busySinceMs !== undefined && performance.now() - busySinceMs < BUSY_MS)
        if (!now || element.hidden) return false
        element.dataset.tone = now.tone
        const isEnd = now.tone === 'good' || now.tone === 'wait'
        const startedAtMs = state.takes.at(-1)!.startedAtMs
        const canShare = call.live.others.size > 0
        show(JSON.stringify([now, clip, canShare]), () => [
          h('div', { className: 'row between' }, h('div', {}, h('h2', {}, now.title), h('p', {}, now.text)),
            isEnd && action('End the call', 'main', () => call.command('end'), console.error)),
          ...(now.moments.length > 0 ? [h('ul', {}, ...now.moments.map((m) => h('li', {},
            h('span', { className: 'at' }, clockText(m.startMs - startedAtMs)),
            h('span', { className: 'what' }, momentText(m, state.people.find((p) => p.id === m.participantId)!)),
            canPlay(m) && player(m, false),
            canPlay(m) && canShare && player(m, true),
            action('It’s fine', 'quiet', () => {
              if (clip?.id === m.id) stop()
              call.accept(m.id)
            }, console.error))))] : []),
        ])
        return isEnd
      },
    }
  }

  /** Everybody together, before and between takes. */
  function greenRoom(): Screen {
    const tiles = h('div', { className: 'tiles' })
    const showTiles = keyed(tiles)
    const [title, people, notice] = [sessionTitle('div'), peopleList(), offline()]
    const record = h('button', { type: 'button', className: 'round', label: 'Record', title: 'Record' }, h('span'))
    const result = band()
    record.onclick = () => {
      // Nobody may hear it in the recording.
      result.stop()
      call.command('start')
    }
    const stop = action('', 'round stop', () => call.command('stop'), console.error)
    stop.append(h('span'))
    stop.title = 'Stop'
    stop.setAttribute('aria-label', 'Stop')
    const problem = notRecording(call)
    const end = action('End the call', 'quiet', () => call.command('end'), console.error)
    return {
      tone: 'calm',
      title: 'Green room',
      element: h('main', {},
        h('div', { className: 'row between' }, title.element, end),
        notice, problem.element, h('div', { className: 'beside' }, tiles, record, stop), result.element, people.element),
      update() {
        title.update()
        people.update()
        showTiles(`${me()?.name} ${peopleKey(guests(), call.live)}`, () => [selfTile(me()?.name ?? 'You', call), ...guests().filter((g) => g.connected).map((g) => otherTile(g, call.live))])
        problem.update()
        end.hidden = result.update()
        // A take can run without this computer, for example when its microphone failed.
        stop.hidden = !call.state?.take
        record.hidden = !stop.hidden
        record.disabled = !call.online || !me()?.ready
        setText(notice, callNotice(call, 'You’re offline. We’re reconnecting.'))
      },
      close: result.stop,
    }
  }

  function recording(): Screen {
    const stop = h('button', { type: 'button', className: 'main' }, 'Stop')
    stop.onclick = () => {
      stop.disabled = true
      call.command('stop')
      setText(stop, 'Stopping')
    }
    /** Two buttons of which one is on. This computer remembers which. */
    const choose = (key: string, first: [id: string, text: string], second: [id: string, text: string]) => {
      let chosen = localStorage.getItem(key) === second[0] ? second[0] : first[0]
      const buttons = [first, second].map(([id, text]) => {
        const button = h('button', { type: 'button' }, text)
        button.onclick = () => {
          chosen = id
          localStorage.setItem(key, id)
          render()
        }
        return { id, button }
      })
      return {
        element: h('div', { className: 'switch', role: 'group', label: 'View' }, ...buttons.map((b) => b.button)),
        get chosen() {
          return chosen
        },
        update(isShown: boolean) {
          this.element.hidden = !isShown
          for (const { id, button } of buttons) button.setAttribute('aria-pressed', String(id === chosen))
        },
      }
    }
    const names = guests().filter((g) => g.connected)
    const pairView = choose('view', ['large', names.length === 1 ? `${names[0]!.name} large` : 'Guest large'], ['side', 'Side by side'])
    const groupView = choose('group-view', ['grid', 'Grid'], ['speaker', 'Speaker'])
    const screen = takeScreen(pairView.element, groupView.element, stop)
    const tiles = new Map<string, HTMLElement>()
    let speaker: string | undefined
    let stopListening: (() => void) | undefined
    const enlarge = () => screen.enlarge(stopListening && speaker ? tiles.get(speaker) : undefined)
    /** Listens only while it is needed. */
    const follow = (isOn: boolean) => {
      if (isOn === Boolean(stopListening)) return
      stopListening?.()
      stopListening = isOn ? watchSpeaker(
        () => guests().filter((g) => g.connected).map((g) => call.live.others.get(g.id) ?? { id: g.id, video: null, audio: null }),
        (id) => {
          speaker = id
          enlarge()
        }) : undefined
    }
    return {
      tone: 'recording',
      title: 'Recording',
      element: screen.element,
      update() {
        const others = guests().filter((g) => g.connected)
        const isGroup = others.length > 1
        pairView.update(!isGroup && guests().length > 0)
        groupView.update(isGroup)
        const isBeside = pairView.chosen === 'side' && !isGroup
        screen.showTiles(`${isBeside} ${peopleKey(others, call.live)}`, () => {
          const mine = selfTile(me()?.name ?? 'You', call, isBeside || others.length === 0 ? '' : 'corner')
          tiles.clear()
          const theirs = others.map((g) => otherTile(g, call.live))
          others.forEach((g, i) => tiles.set(g.id, theirs[i]!))
          return isBeside ? [mine, ...theirs] : [...theirs, mine]
        })
        follow(isGroup && groupView.chosen === 'speaker')
        enlarge()
        const { line, problems } = call.state ? takeStatus(call.state, call.clock.now()) : { line: '', problems: [] }
        // While offline, what the server last said about people is old.
        const notices = [
          callNotice(call, 'You’re offline. Everyone is still being recorded, and we’re reconnecting. If you press Stop, it reaches them when you’re back.'),
          ...(call.online ? problems : [call.trouble ? TROUBLES[call.trouble] : '']),
        ].filter(Boolean)
        // One thing at a time. What stops the recording comes before how it sounds.
        const moments = call.online ? (call.state?.moments ?? []).filter((m) => m.takeId === call.state?.take?.id) : []
        const warning = notices.length === 0 ? warnings.pick([...moments, ...(call.online ? struggling(call.state?.people ?? []) : [])], call.clock.local()) : undefined
        const person = call.state?.people.find((p) => p.id === warning?.participantId)
        const waiting = moments.filter((m) => m !== warning).length
        const later = waiting > 0 && `${waiting} ${waiting === 1 ? 'moment' : 'moments'} to check after Stop`
        screen.update(call, call.online ? [line, later].filter(Boolean).join('. ') : '', warning && person ? [warningText(warning, person)] : notices, warning && (() => {
          warnings.close()
          render()
        }))
      },
      close() {
        follow(false)
        screen.close()
      },
    }
  }

  /** What was recorded, in numbers. */
  function numbers() {
    const element = h('div', { className: 'two' })
    const show = keyed(element)
    let people: PersonStats[] = []
    let loaded = ''
    let failedAtMs = -Infinity
    async function load(key: string): Promise<void> {
      loaded = key
      try {
        const answer = await api<{ people: PersonStats[] }>(`/${sessionId}/stats`)
        if (loaded !== key) return
        people = answer.people
        render()
      } catch (error) {
        console.error(error)
        // The page is fine without them, so it asks again later.
        failedAtMs = call.clock.local()
        loaded = ''
      }
    }
    const facts = (title: string, rows: string[][]) => h('section', {}, h('h2', {}, title),
      h('ul', { className: 'facts' }, ...rows.map(([name, what, size]) => h('li', {}, h('strong', {}, name), h('span', {}, what), h('span', {}, size)))))
    return {
      element,
      /** For example "42 minutes in 2 takes, 5.7 GB". */
      get total(): string {
        const { takes } = call.state!
        const length = lengthText(totalLength(takes)) + (takes.length > 1 ? ` in ${takes.length} takes` : '')
        return [length, people.length > 0 && sizeText(people.reduce((sum, p) => sum + p.bytes, 0))].filter(Boolean).join(', ')
      },
      update() {
        const { takes, people: all } = call.state!
        if (takes.length === 0) return
        // Not with every piece that comes late. Each answer takes reading all of them.
        const key = JSON.stringify([takes.map((t) => [t.id, t.status]), all.map((p) => p.done)])
        if (key !== loaded && call.clock.local() - failedAtMs > 10_000) void load(key)
        show(JSON.stringify([takes, people]), () => [
          facts('Takes', takes.map((t, i) => [`Take ${i + 1}`, timeText(t.startedAtMs), takeLength(t)])),
          ...(people.length > 0 ? [facts('People', people.map((p) => [p.name, pictureText(p.picture), sizeText(p.bytes)]))] : []),
        ])
      },
    }
  }

  function wrapUp(): Screen {
    const title = sessionTitle('div')
    const isDone = done()
    const stats = numbers()
    const [heading, text] = [h('h1', { className: 'state' }), h('p', { className: 'lead' })]
    const [copy, notice, failure, stuck] = [links(), offline(), h('p', { className: 'notice', role: 'alert' }), saveCopies(call, 'your editor')]
    const bars = h('div', { className: 'stack' })
    const showBars = keyed(bars)
    const finish = action('Finish with what’s here', 'quiet', () => api(`/${sessionId}/finish`, 'POST'), () => setText(failure, 'That didn’t work. Try again.'))
    return {
      tone: !done() ? 'uploading' : badge() === 'Complete' ? 'done' : 'calm',
      title: `Wrap-up: ${done() ? 'all here' : 'uploading'}`,
      element: h('main', {},
        h('div', { className: 'row between' }, title.element, allSessions()),
        heading, text, notice, failure, stuck.element,
        h('div', { className: isDone ? 'stack' : 'stack push' }, isDone && stats.element, bars,
          h('div', { className: 'row' }, action('Record another take', 'main', () => call.command('reopen'), console.error), copy.element, finish))),
      update() {
        const state = call.state!
        const waiting = state.people.filter((p) => !p.done)
        const names = joinNames(waiting.map((p) => (p.role === 'host' ? 'your computer' : p.name)))
        title.update()
        copy.update()
        copy.element.hidden = isDone && badge() === 'Complete'
        if (isDone) stats.update()
        stuck.update()
        text.hidden = call.failing.length > 0
        finish.hidden = done()
        setText(heading, done() ? (badge() === 'Complete' ? 'Everything is here' : badge()) : waiting.length ? `Waiting for ${names}` : 'Almost there')
        setText(text, done()
          ? state.takes.length ? `${state.takes.length === 1 ? 'The take is' : 'Every take is'} ready. ${stats.total}.` : 'The call is over.'
          : waiting.some((p) => p.role === 'guest' && !p.connected && p.link)
            ? 'Someone left before their upload was done. Send them the same link again, to open in the same browser.'
            : 'The uploads are still going. Keep this page open until your own is done.')
        const total = state.people.reduce((sum, p) => sum + p.chunks - p.stored, 0)
        remaining.add(call.clock.local(), total)
        const people = state.people.filter((p) => p.chunks > 0 && !(isDone && p.done)).map((p) => ({ name: p.name, percent: p.done ? 100 : Math.min(99, Math.floor((100 * p.stored) / p.chunks)), done: p.done }))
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
    if (state && (call.joined || call.rejoining || state.take || state.ended)) isSettingUp = true
    if (!state || call.rejoining) return stage.show('connecting', () => message('calm', 'Connecting', 'If this takes long, check your internet connection.'))
    if (state.ended) return stage.show(`wrap-up ${done() && badge()}`, wrapUp)
    if (!isSettingUp && opensOnLinks(state)) return stage.show('invites', invites)
    stage.show(call.joined ? `green room ${call.media?.id}` : 'mic check', call.joined ? greenRoom : micCheck)
  }

  call.connect(member)
  render()
}

const isSettled = (state: SessionState | undefined) => state !== undefined && state.takes.every((t) => t.status !== 'waiting')

async function start(): Promise<void> {
  if (!isSupported()) return stage.show('unsupported', () => message('calm', 'Open this in another browser', unsupported))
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
