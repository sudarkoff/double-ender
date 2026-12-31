import '@fontsource-variable/schibsted-grotesk'
import './style.css'
import { CONSENT } from '../src/shared/protocol.ts'
import { isSupported } from './lib/browser.ts'
import { Call, forgetSession } from './lib/call.ts'
import { guestScreen, minutesText, TROUBLES } from './lib/describe.ts'
import { findMembership, type Membership, saveMembership } from './lib/membership.ts'
import { callNotice, keyed, notRecording, otherTile, peopleKey, playOthers, saveCopies, selfTile, setupScreen, takeScreen, unsupported } from './lib/screens.ts'
import { action, h, message, progressBar, type Screen, setText, Stage } from './lib/ui.ts'

interface Invite {
  sessionId: string
  participantId: string
  hostName: string
  guestName: string
  ended: boolean
}

const token = location.pathname.split('/')[2] ?? ''
const stage = new Stage()
const badLink = () => message('calm', 'This link doesn’t work', 'Ask the person who invited you for a new one.')
const deleted = () => message('calm', 'This recording was deleted', 'There is nothing left to do. You can close this page.')

async function start(): Promise<void> {
  if (!isSupported()) return stage.show('unsupported', () => message('calm', 'Open this link in another browser', unsupported))
  const answer = await fetch(`/guest/api/${token}`)
  if (answer.status === 410) {
    stage.show('deleted', deleted)
    return forgetSession(token.split('.')[0]!)
  }
  // A link that was replaced still brings back someone who has already joined.
  const found: Invite | undefined = answer.ok ? await answer.json() : undefined
  // Two guests can share a browser, and each has to agree for themselves.
  let member = findMembership(token.split('.')[0]!, 'guest', found?.participantId)
  if (!found && !member) {
    if (answer.status === 404) return stage.show('bad-link', badLink)
    throw new Error(`${answer.status}`)
  }
  const invite: Invite = found ?? { sessionId: member!.sessionId, participantId: member!.participantId, hostName: member!.hostName ?? 'your host', guestName: member!.guestName ?? '', ended: false }
  let { hostName, guestName } = invite

  const call = await Call.open(() => render())
  /** What the link says since they were put out. */
  let link: { works: boolean; ended: boolean } | undefined
  let lastCheckMs = 0
  function checkLink(): void {
    if (link || Date.now() - lastCheckMs < 5000) return
    lastCheckMs = Date.now()
    fetch(`/guest/api/${token}`).then(async (answer) => {
      if (answer.ok) link = { works: true, ended: ((await answer.json()) as Invite).ended }
      else if ([404, 410].includes(answer.status)) link = { works: false, ended: false }
      render()
    }).catch(console.error)
  }
  const play = playOthers(call.live)
  const header = () => h('div', { className: 'name' }, `A conversation with ${hostName}`)

  async function agree(): Promise<void> {
    const response = await fetch(`/guest/api/${token}/join`, { method: 'POST', body: JSON.stringify({ consentTextVersion: CONSENT.version }) })
    // The call ended while they were reading.
    if (response.status === 409) return location.reload()
    if (!response.ok) throw new Error(`${response.status}`)
    const { sessionId, participantId, secret } = (await response.json()) as Membership
    member = { sessionId, participantId, secret, role: 'guest', hostName, guestName }
    saveMembership(member)
    link = undefined
    lastCheckMs = 0
    call.connect(member)
  }

  const screens: Record<ReturnType<typeof guestScreen>, () => Screen> = {
    consent() {
      const box = h('input', { type: 'checkbox' })
      const notice = h('p', { className: 'notice', role: 'alert' })
      const go = action('Turn on camera and mic', 'main', agree, () => setText(notice, 'We can’t reach the server. Check your connection and try again.'))
      const hint = h('p', { className: 'hint' }, 'Tick the box to go on.')
      const check = () => {
        go.disabled = !box.checked
        hint.hidden = box.checked
      }
      box.onchange = check
      check()
      return {
        tone: 'calm',
        title: 'Is it OK to record you?',
        element: h('main', {}, header(), h('div', { className: 'split' },
          h('div', { className: 'stack' },
            h('h1', {}, `Hi ${guestName}. First, is it OK to record you?`),
            h('label', { className: 'consent' }, box, h('span', {}, CONSENT.text)),
            notice, h('div', {}, go), hint),
          h('div', { className: 'tile preview off' }, 'Your camera and microphone are off. They turn on after you agree.'))),
      }
    },
    connecting: () => message('calm', 'Connecting', 'If this takes long, check your internet connection.'),
    setup: () => setupScreen({ call, heading: 'Look and sound OK?', button: `Join ${hostName}` }),
    waiting,
    recording,
    uploading() {
      const bar = progressBar()
      const [sent, left] = [h('strong'), h('span')]
      const lead = h('p', { className: 'lead' }, `The recording is over. Your computer is still sending it to ${hostName}. You can use other apps in the meantime.`)
      const hint = h('p', {}, 'Keep your laptop open and plugged in. If this tab closes, open the same link again and it will pick up where it left off.')
      const stuck = saveCopies(call, hostName)
      return {
        tone: 'uploading',
        title: 'Keep this open',
        element: h('main', {},
          h('h1', { className: 'state' }, 'Keep this open'),
          lead,
          stuck.element,
          h('div', { className: 'stack push' },
            h('div', { className: 'row between' }, sent, left), bar.element,
            hint)),
        update() {
          stuck.update()
          bar.set(call.percentSent, 'Sent')
          setText(sent, `${call.percentSent}% sent`)
          const isFailing = call.failing.length > 0
          lead.hidden = hint.hidden = isFailing
          setText(left, call.online ? (isFailing ? 'Trying again' : minutesText(call.timeLeft.minutes())) : 'No connection. It goes on when you’re back online')
        },
      }
    },
    done() {
      const text = h('p', { className: 'lead' })
      const stuck = saveCopies(call, hostName)
      return {
        tone: 'done',
        title: 'All done',
        element: h('main', {}, h('h1', { className: 'state' }, 'All done,', h('br'), 'you can close this'), text, stuck.element),
        update() {
          stuck.update()
          setText(text, call.me && call.stuck.size === 0 && call.me.stored === call.me.chunks
            ? `${hostName} has your whole recording. Thank you, ${guestName}.`
            : call.stuck.size > 0
              ? `Please send the files you saved to ${hostName}. Thank you, ${guestName}.`
              : `${hostName} has everything this computer could send. Thank you, ${guestName}.`)
        },
      }
    },
    save() {
      const stuck = saveCopies(call, hostName)
      return {
        tone: 'uploading',
        title: 'Save your recording',
        element: h('main', {}, h('h1', { className: 'state' }, 'Save your recording'), stuck.element),
        update: stuck.update,
      }
    },
    'rest-elsewhere': () => message('uploading', 'Not everything is here yet',
      `This window has sent all it has, but ${hostName} is still missing part of your recording. If you also joined from another window, browser or computer, open this link there and leave it open until it says “All done”.`),
    again: () => message('calm', `${hostName} opened the call again`, 'Your camera and microphone are off. They turn on when you go on.',
      h('div', {}, action('Turn on camera and mic', 'main', () => {
        call.wasOver = false
        render()
      }, console.error))),
    over: () => message('calm', 'This call is over', 'Nothing was recorded on this computer. You can close this page.'),
    elsewhere: () => message('calm', 'You joined in another window',
      call.pending > 0
        ? 'This one has stopped recording, but it is still sending. Leave it open until the other window says “All done”.'
        : 'This one has stopped, and has sent all it had. You can close it.',
      h('div', {}, action('Join here instead', 'main', () => location.reload(), console.error))),
    deleted,
    'bad-link': badLink,
  }

  /** The host's place is kept even before they are there. */
  function pictures(showTiles: (key: string, build: () => HTMLElement[]) => void): void {
    const others = (call.state?.people ?? []).filter((p) => p.id !== call.me?.id && (p.connected || p.role === 'host'))
    showTiles(peopleKey(others, call.live), () => [...others.map((p) => otherTile(p, call.live)), selfTile('You', call, 'corner')])
  }
  /** While the line works, the host sees any trouble and can deal with it. */
  const troubles = (offline: string) => callNotice(call, [offline, call.trouble && TROUBLES[call.trouble]].filter(Boolean).join(' '))

  function waiting(): Screen {
    const notice = h('p', { className: 'notice', role: 'status' })
    const line = h('p')
    const problem = notRecording(call)
    const tiles = h('div', { className: 'tiles' })
    const showTiles = keyed(tiles)
    return {
      tone: 'calm',
      title: 'You’re in',
      element: h('main', {},
        h('h1', { className: 'live' }, 'You’re in, not recording yet'),
        notice,
        problem.element,
        tiles,
        line),
      update() {
        setText(line, `Keep this tab open. ${hostName} starts the recording.`)
        problem.update()
        pictures(showTiles)
        setText(notice, troubles('You’re offline. We’re reconnecting.'))
      },
    }
  }

  function recording(): Screen {
    const screen = takeScreen()
    return {
      tone: 'recording',
      title: 'Recording',
      element: screen.element,
      update() {
        pictures(screen.showTiles)
        screen.update(call, `Keep this tab open. Want something left out? Just tell ${hostName}.`,
          [troubles('You’re offline. You’re still being recorded, and we’re reconnecting.')])
      },
      close: screen.close,
    }
  }

  function render(): void {
    play()
    // Names can change during the call.
    hostName = call.state?.people.find((p) => p.role === 'host')?.name ?? hostName
    guestName = call.me?.name ?? guestName
    const isOut = call.closed === 'refused'
    if (isOut) checkLink()
    const name = guestScreen({
      member: member !== undefined,
      joined: call.joined,
      recording: call.takeId !== null,
      pending: call.pending,
      unsaved: call.unsaved,
      saved: call.stuck.size - call.unsaved,
      wasOver: call.wasOver,
      ended: isOut ? (link?.ended ?? false) : (call.state?.ended ?? invite.ended),
      me: call.rejoining ? undefined : call.me,
      closed: call.closed,
      link: link && (link.works ? 'works' : 'dead'),
    })
    const details = name === 'waiting' || name === 'recording' ? call.media?.id : name === 'elsewhere' ? call.pending > 0 : ''
    stage.show(`${name} ${details}`, screens[name])
  }

  if (member) call.connect(member)
  render()
}

start().catch((error) => {
  console.error(error)
  stage.show('failed', () => message('calm', 'We can’t reach the server', 'Check your internet connection and reload this page.'))
})
