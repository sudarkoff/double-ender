import type { Person } from '../../src/shared/protocol.ts'
import { type Call, isAbort } from './call.ts'
import { type Devices, type Level, levelHint, watchLevel } from './media.ts'
import { action, h, progressBar, type Screen, setText } from './ui.ts'

export const unsupported = 'This needs an up-to-date Chrome or Edge on a laptop or desktop computer.'

const LEVELS: Record<Level, string> = {
  silent: 'We can’t hear you',
  quiet: 'Too quiet',
  good: 'We hear you',
  loud: 'Too loud',
}

export function mediaError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : ''
  if (name === 'NotAllowedError') return 'Your browser is blocking the camera or microphone. Click the icon at the left of the address bar, allow both, and try again.'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'We can’t find a camera and a microphone. Plug them in and try again.'
  if (name === 'NotReadableError') return 'Another app is using your camera or microphone. Close it and try again.'
  return 'Something went wrong. Reload the page and try again.'
}

export function selfView(stream: MediaStream | null): HTMLVideoElement {
  const video = h('video', { muted: true, autoplay: true, playsInline: true, label: 'Your camera' })
  video.srcObject = stream
  return video
}

export function tile(name: string, stream?: MediaStream | null, className = ''): HTMLElement {
  // The other side's picture comes with the live call.
  return h('div', { className: `tile ${className}` },
    stream ? selfView(stream) : h('div', { className: 'big' }, name),
    stream ? h('div', { className: 'who' }, name) : null)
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

export function peopleKey(people: Person[]): string {
  return people.map((p) => `${p.id}:${p.connected}`).join()
}

interface SetupOptions {
  call: Call
  heading: string
  button: string
  /** Shown under the button. */
  extra?: HTMLElement
  updateExtra?(): void
}

/** Choosing and checking the camera and microphone. */
export function setupScreen({ call, heading, button, extra, updateExtra }: SetupOptions): Screen {
  const devices: Devices = {
    headphones: call.member?.headphones ?? true,
    ...(call.member?.camera && { camera: call.member.camera }),
    ...(call.member?.microphone && { microphone: call.member.microphone }),
  }
  const notice = h('p', { className: 'notice', role: 'alert' })
  const preview = h('div', { className: 'tile preview' })
  const level = progressBar('bar meter')
  const levelText = h('span', { className: 'hint' })
  const camera = h('select')
  const microphone = h('select')
  let stopLevel = () => {}
  let closed = false

  async function open(): Promise<void> {
    join.disabled = true
    stopLevel()
    let stream: MediaStream
    try {
      stream = await call.openDevices(devices)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'OverconstrainedError') || !(devices.camera || devices.microphone)) throw error
      // A device from last time is gone.
      delete devices.camera
      delete devices.microphone
      stream = await call.openDevices(devices)
    }
    if (closed) return
    stopLevel()
    setText(notice, '')
    preview.replaceChildren(selfView(stream), h('div', { className: 'who' }, 'You'))
    stopLevel = watchLevel(stream, (db) => {
      level.set(Math.max(0, Math.min(100, ((db + 60) / 60) * 100)), 'Microphone level')
      setText(levelText, LEVELS[levelHint(db)])
    })
    const all = await navigator.mediaDevices.enumerateDevices()
    for (const [select, kind, track] of [
      [camera, 'videoinput', stream.getVideoTracks()[0]],
      [microphone, 'audioinput', stream.getAudioTracks()[0]],
    ] as const) {
      select.replaceChildren(...all.filter((d) => d.kind === kind).map((d) => new Option(d.label, d.deviceId)))
      select.value = track?.getSettings().deviceId ?? ''
    }
    join.disabled = false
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
  join.onclick = () => call.join(devices)
  void navigator.storage.persist()
  open().catch(failed)

  return {
    tone: 'calm',
    title: heading,
    element: h('main', {},
      h('div', { className: 'split' },
        h('div', { className: 'stack' }, preview, h('div', { className: 'row' }, h('span', { className: 'name' }, 'Your mic'), level.element, levelText)),
        h('div', { className: 'stack' },
          h('h1', {}, heading),
          notice,
          h('label', { className: 'field' }, h('span', {}, 'Camera'), camera),
          h('label', { className: 'field' }, h('span', {}, 'Microphone'), microphone),
          h('fieldset', {}, h('legend', {}, 'Are you wearing headphones?'), choice('Yes', true), choice('I don’t have any', false)),
          h('div', { className: 'row' }, join, extra)))),
    ...(updateExtra && { update: updateExtra }),
    close() {
      closed = true
      stopLevel()
    },
  }
}

/** Buttons for tracks that could not be uploaded. */
export function saveCopies(call: Call, sendTo: string) {
  const element = h('div', { className: 'stack' })
  const render = keyed(element)
  return {
    element,
    update: () =>
      render([...call.stuck.values()].map((t) => `${t.trackId} ${t.isSaved}`).join(), () =>
        call.stuck.size === 0 ? [] : [
          h('p', {}, `Part of the recording couldn’t be uploaded. Save a copy of each file and send it to ${sendTo}.`),
          h('div', { className: 'row' }, ...[...call.stuck.values()].map((track) =>
            action(`Save the ${track.kind === 'cam' ? 'video' : 'sound'}${track.isSaved ? ' again' : ''}`, track.isSaved ? 'quiet' : 'main', () => call.save(track), console.error))),
        ]),
  }
}

/** Shown on the calm screens when a take is running and this computer isn't in it. */
export function notRecording(call: Call) {
  const element = h('div', { className: 'notice row between', role: 'alert' },
    h('span', {}, 'This computer isn’t recording. Check your camera and microphone, then join again.'),
    action('Check camera and mic', 'quiet', () => call.backToSetup(), console.error))
  return { element, update: () => void (element.hidden = !(call.state?.take && call.trouble)) }
}
