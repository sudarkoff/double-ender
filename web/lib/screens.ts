import type { TrackRecord } from '../../src/recorder/types.ts'
import type { Person } from '../../src/shared/protocol.ts'
import { isSafari } from './browser.ts'
import { type Call, isAbort } from './call.ts'
import type { LiveCall } from './live.ts'
import { bestColumns, rowHeight } from './layout.ts'
import { type Devices, type Level, levelHint, watchLevel } from './media.ts'
import { clockText } from './progress.ts'
import { action, h, progressBar, type Screen, setText } from './ui.ts'

export const unsupported = 'This needs an up-to-date Chrome, Edge or Safari on a laptop or desktop computer.'

const LEVELS: Record<Level, string> = {
  silent: 'We can’t hear you',
  quiet: 'Too quiet',
  good: 'We hear you',
  loud: 'Too loud',
}

export function mediaError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : ''
  if (name === 'NotAllowedError') {
    const where = isSafari() ? 'In the Safari menu at the top of the screen, open the settings for this website' : 'Click the icon at the left of the address bar'
    return `Your browser is blocking the camera or microphone. ${where}, allow both, and try again.`
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'We can’t find a camera and a microphone. Plug them in and try again.'
  if (name === 'NotReadableError') return 'Another app is using your camera or microphone. Close it and try again.'
  return 'Something went wrong. Reload the page and try again.'
}

/** Muted, because the sound of the others comes from `playOthers`. */
function view(stream: MediaStream | null, label: string, className = ''): HTMLVideoElement {
  const video = h('video', { className, muted: true, autoplay: true, playsInline: true, label })
  video.srcObject = stream
  return video
}

/** Mirrored, as people know themselves. */
export const selfView = (stream: MediaStream | null) => view(stream, 'Your camera', 'mirror')

/** A picture with a name on it, or only the name until there is a picture. */
function tile(name: string, video: HTMLVideoElement | null, className = ''): HTMLElement {
  // The frame takes the shape of the camera once that is known, and of a phone when it is turned.
  const reshape = () => void (video?.videoWidth && video.parentElement?.style.setProperty('--ratio', String(video.videoWidth / video.videoHeight)))
  video?.addEventListener('loadedmetadata', reshape)
  video?.addEventListener('resize', reshape)
  return h('div', { className: `tile ${className}` },
    video ? h('div', { className: 'frame' }, video, h('div', { className: 'who' }, name)) : h('div', { className: 'big' }, name))
}

export const selfTile = (name: string, call: Call, className = '') => tile(name, call.media && selfView(call.media), className)

export function otherTile(person: Person, live: LiveCall): HTMLElement {
  const track = live.others.get(person.id)?.video
  return tile(person.name, track ? view(new MediaStream([track]), person.name) : null)
}

/** Plays everyone's sound. The players are not part of any screen, so a change of screens doesn't interrupt them. */
export function playOthers(live: LiveCall): () => void {
  const players = new Map<string, { track: MediaStreamTrack; audio: HTMLAudioElement }>()
  return () => {
    for (const [id, { track, audio }] of players) {
      if (live.others.get(id)?.audio === track) continue
      audio.srcObject = null
      players.delete(id)
    }
    for (const { id, audio: track } of live.others.values()) {
      if (!track) continue
      let player = players.get(id)
      if (!player) {
        player = { track, audio: new Audio() }
        player.audio.srcObject = new MediaStream([track])
        players.set(id, player)
      }
      // Chrome may refuse until the person has clicked something, so the next update tries again.
      if (player.audio.paused) player.audio.play().catch(() => {})
    }
  }
}

/** What to say when the call or its backup is in trouble. The recording comes first, so being offline does too. */
export function callNotice(call: Call, offline: string): string {
  if (!call.online) return offline
  if (call.shouldReload) return 'Your camera has slowed down. Reload this page to fix it. The recording so far is safe.'
  if (call.isCallDown) return 'You can’t see or hear each other yet. We’re connecting the call. Recording works either way.'
  return call.state?.backup === 'failed' ? 'The backup of the call isn’t running. The real recording is fine.' : ''
}

/** Rebuilds the children only when `key` changes, so that videos don't flicker. */
export function keyed(element: HTMLElement) {
  let last: string | undefined
  return (key: string, build: () => HTMLElement[]) => {
    if (key === last) return
    last = key
    element.replaceChildren(...build())
  }
}

export function peopleKey(people: Person[], live: LiveCall): string {
  return people.map((p) => `${p.id}:${p.name}:${p.connected}:${live.others.get(p.id)?.video?.id}`).join()
}

function fullScreenButton() {
  const root = document.documentElement
  const button = h('button', { type: 'button', className: 'quiet' })
  const update = () => setText(button, document.fullscreenElement ? 'Exit full screen' : 'Full screen')
  button.hidden = !document.fullscreenEnabled
  button.onclick = () => void (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen()).catch(console.error)
  document.addEventListener('fullscreenchange', update)
  update()
  return {
    button,
    close() {
      document.removeEventListener('fullscreenchange', update)
      // The next screens have no button for it.
      if (document.fullscreenElement) document.exitFullscreen().catch(console.error)
    },
  }
}

/** The screen during a take: the pictures get all the room, and the rest is in one bar below them. */
export function takeScreen(...controls: (HTMLElement | false)[]) {
  const tiles = h('div', { className: 'tiles' })
  const notice = h('p', { role: 'status' })
  const gotIt = h('button', { type: 'button', className: 'quiet' }, 'Got it')
  const noticeRow = h('div', { className: 'notice' }, notice, gotIt)
  const time = h('div', { className: 'time' })
  const line = h('p', { className: 'line' })
  const full = fullScreenButton()
  const show = keyed(tiles)
  /** The picture that is large, with the others in a row below it. Without one they all have the same size. */
  let large: HTMLElement | undefined
  const arrange = () => {
    tiles.classList.toggle('with-large', Boolean(large))
    for (const tile of tiles.children) tile.classList.toggle('large', tile === large)
    tiles.style.setProperty('--row', `${rowHeight(tiles.childElementCount - 1, tiles.clientWidth, tiles.clientHeight)}px`)
    const inCorner = tiles.childElementCount === 2 && tiles.querySelector('.corner') ? 1 : 0
    tiles.style.setProperty('--columns', String(bestColumns(tiles.childElementCount - inCorner, tiles.clientWidth, tiles.clientHeight)))
  }
  const observer = new ResizeObserver(arrange)
  observer.observe(tiles)
  return {
    element: h('main', { className: 'take' }, tiles, noticeRow,
      h('div', { className: 'controls' }, h('h1', {}, 'Recording'), time, line, full.button, ...controls)),
    showTiles(key: string, build: () => HTMLElement[]) {
      show(key, build)
      arrange()
    },
    /** Only changes sizes, so that no picture goes black for a moment. */
    enlarge(tile: HTMLElement | undefined) {
      if (tile === large) return
      large = tile
      arrange()
    },
    /** `onGotIt` is there when the host can close the notice. */
    update(call: Call, text: string, notices: string[], onGotIt?: () => void) {
      const { take } = call.state ?? {}
      if (take) setText(time, clockText(call.clock.now() - take.startedAtMs))
      setText(line, text)
      setText(notice, notices.filter(Boolean).join('\n'))
      noticeRow.hidden = !notice.textContent
      gotIt.hidden = !onGotIt
      gotIt.onclick = onGotIt ?? null
    },
    close() {
      observer.disconnect()
      full.close()
    },
  }
}

interface SetupOptions {
  call: Call
  /** For the browser tab, if it isn't the heading. */
  title?: string
  heading: string
  button: string
  /** Two people may share this computer, each with their own microphone. */
  canBeTwo?: boolean
  /** Shown above everything else. */
  top?: HTMLElement
  /** Shown under the button. */
  extra?: HTMLElement
  updateExtra?(): void
}

/** Choosing and checking the camera and microphone. */
export function setupScreen({ call, heading, title = heading, button, canBeTwo, top, extra, updateExtra }: SetupOptions): Screen {
  const devices: Devices = {
    headphones: call.member?.headphones ?? true,
    ...(call.member?.camera && { camera: call.member.camera }),
    ...(call.member?.microphone && { microphone: call.member.microphone }),
  }
  const notice = h('p', { className: 'notice', role: 'alert' })
  const preview = h('div', { className: 'tile preview' })
  const meters = [progressBar('bar meter'), progressBar('bar meter')] as const
  const sides = [h('span', { className: 'name' }, 'Your mic'), h('span', { className: 'name' }, 'Right')] as const
  sides[1].hidden = meters[1].element.hidden = true
  const levelText = h('span', { className: 'hint' })
  const levels = h('div', { className: 'levels' }, sides[0], meters[0].element, sides[1], meters[1].element, levelText)
  const same = h('p', { className: 'aside', role: 'status' })
  const SAME = 'Left and right are the same sound. That’s fine for one person. If two people are on two mics, their voices can’t be separated later.'
  const camera = h('select')
  const microphone = h('select')
  let known = call.me?.name ?? ''
  const name = h('input', { value: known, maxLength: 80 })
  let stopMeters = () => {}
  const stopLevel = () => {
    stopMeters()
    // What they showed was about the microphone from before.
    for (const meter of meters) meter.set(0, 'Microphone level')
    setText(levelText, '')
    setText(same, '')
  }
  let closed = false
  let isOpening = false
  let isJoining = false
  const allow = () => void (join.disabled = isOpening || isJoining)

  async function open(): Promise<void> {
    isOpening = true
    allow()
    stopLevel()
    let stream: MediaStream
    try {
      stream = await call.openDevices(devices)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'OverconstrainedError') || !(devices.camera || devices.microphone)) throw error
      if (closed) return
      // A device from last time is gone.
      delete devices.camera
      delete devices.microphone
      stream = await call.openDevices(devices)
    }
    if (closed) return
    stopLevel()
    setText(notice, '')
    preview.replaceChildren(selfView(stream), h('div', { className: 'who' }, 'You'))
    stopMeters = watchLevel(stream, ({ peaks, isPair, isSame }) => {
      peaks.forEach((db, i) => {
        const label = isPair ? `${i ? 'Right' : 'Left'} microphone level` : 'Microphone level'
        meters[i]!.set(Math.max(0, Math.min(100, ((db + 60) / 60) * 100)), label)
      })
      levels.classList.toggle('pair', isPair)
      setText(sides[0], isPair ? 'Left' : 'Your mic')
      sides[1].hidden = meters[1].element.hidden = !isPair
      setText(levelText, LEVELS[levelHint(Math.max(...peaks))])
      setText(same, canBeTwo && isPair && isSame ? SAME : '')
    })
    const all = await navigator.mediaDevices.enumerateDevices()
    for (const [select, kind, track] of [
      [camera, 'videoinput', stream.getVideoTracks()[0]],
      [microphone, 'audioinput', stream.getAudioTracks()[0]],
    ] as const) {
      select.replaceChildren(...all.filter((d) => d.kind === kind).map((d) => new Option(d.label, d.deviceId)))
      select.value = track?.getSettings().deviceId ?? ''
    }
    isOpening = false
    allow()
  }
  const failed = (error: unknown) => {
    if (closed || isAbort(error)) return
    console.error(error)
    setText(notice, mediaError(error))
    preview.replaceChildren(action('Try again', 'quiet', open, failed))
  }
  const change = (patch: Partial<Devices>) => {
    Object.assign(devices, patch)
    open().catch(failed)
  }
  camera.onchange = () => change({ camera: camera.value })
  microphone.onchange = () => change({ microphone: microphone.value })
  const choice = (text: string, headphones: boolean) => {
    const input = h('input', { type: 'radio', name: 'headphones', checked: devices.headphones === headphones })
    input.onchange = () => change({ headphones })
    return h('label', { className: 'choice' }, input, text)
  }
  const join = h('button', { type: 'button', className: 'main', disabled: true }, button)
  join.onclick = async () => {
    const wanted = name.value.trim()
    if (!wanted) {
      setText(notice, 'Type your name first.')
      return name.focus()
    }
    isJoining = true
    allow()
    try {
      if (wanted !== known && !(await call.rename(wanted))) {
        name.value = known
        setText(notice, `Names can’t change while someone is being recorded, so you’re still ${known}. Press ${button} to go on.`)
        return
      }
      // They may have picked another camera in the meantime, which is still opening.
      if (!closed && !isOpening) call.join(devices)
    } catch (error) {
      console.error(error)
      setText(notice, 'Your name couldn’t be saved. Try again.')
    } finally {
      isJoining = false
      allow()
    }
  }
  name.onkeydown = (event) => {
    if (event.key === 'Enter' && !event.isComposing) join.click()
  }
  void navigator.storage.persist()
  open().catch(failed)

  return {
    tone: 'calm',
    title,
    element: h('main', {},
      top,
      h('div', { className: 'split' },
        h('div', { className: 'stack' }, preview, levels, same),
        h('div', { className: 'stack' },
          h('h1', {}, heading),
          notice,
          h('label', { className: 'field' }, h('span', {}, 'Your name on the recording'), name),
          h('label', { className: 'field' }, h('span', {}, 'Camera'), camera),
          h('label', { className: 'field' }, h('span', {}, 'Microphone'), microphone),
          h('fieldset', {}, h('legend', {}, 'Are you wearing headphones?'), choice('Yes', true), choice('I don’t have any', false)),
          h('div', { className: 'row' }, join, extra)))),
    update() {
      updateExtra?.()
      const now = call.me?.name
      if (now === undefined || now === known) return
      // The host corrected it. What the person has typed themselves stays.
      if (name.value === known) name.value = now
      known = now
    },
    close() {
      closed = true
      stopLevel()
    },
  }
}

/** Buttons for tracks that could not be uploaded, or that aren't getting through. */
export function saveCopies(call: Call, sendTo: string) {
  const element = h('div', { className: 'stack' })
  const render = keyed(element)
  const notice = h('p', { className: 'notice', role: 'alert' })
  const failed = (error: unknown) => {
    // They closed the window for saving.
    if (!isAbort(error)) setText(notice, 'That file couldn’t be saved. The disk may be too full. Make some room and try again.')
  }
  const save = (track: Track) => {
    setText(notice, '')
    return call.save(track)
  }
  type Track = TrackRecord & { isSaved?: boolean }
  const key = (tracks: Track[]) => tracks.map((t) => `${t.trackId} ${t.isSaved}`).join()
  const buttons = (tracks: Track[]) => h('div', { className: 'row' }, ...tracks.map((track) =>
    action(`Save the ${track.kind === 'cam' ? 'video' : 'sound'}${track.isSaved ? ' again' : ''}`, track.isSaved ? 'quiet' : 'main', () => save(track), failed)))
  return {
    element,
    update() {
      const [stuck, failing] = [[...call.stuck.values()], call.failing.filter((t) => !call.stuck.has(t.trackId))]
      render(`${key(stuck)} ${key(failing)} ${call.hasGap}`, () => [
        ...(failing.length ? [
          h('p', { className: 'lead' }, `The upload isn’t getting through. We’ll keep trying. If you can’t wait, save these files and send them to ${sendTo}.`),
          buttons(failing),
          call.hasGap && h('p', {}, 'A file you saved isn’t complete. Keep this page open too.'),
        ].filter((e) => e !== false) : []),
        ...(stuck.length ? [h('p', {}, `Part of the recording couldn’t be uploaded. Save a copy of each file and send it to ${sendTo}.`), buttons(stuck)] : []),
        ...(failing.length + stuck.length ? [notice] : []),
      ])
    },
  }
}

/** Shown on the calm screens when a take is running and this computer isn't in it. */
export function notRecording(call: Call) {
  const element = h('div', { className: 'notice row between', role: 'alert' },
    h('span', {}, 'This computer isn’t recording. Check your camera and microphone, then join again.'),
    action('Check camera and mic', 'quiet', () => call.backToSetup(), console.error))
  return { element, update: () => void (element.hidden = !(call.state?.take && call.trouble)) }
}
