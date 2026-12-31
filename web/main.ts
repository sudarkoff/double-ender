// A throwaway page that drives the recorder and the session API. Plan 3 replaces it.
import { type Alert, localClock, Recorder, recover, saveCopy, Store } from '../src/recorder/index.ts'
import { httpTransport } from './transport.ts'

declare global {
  interface Window {
    showSaveFilePicker(options: { suggestedName: string }): Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>
  }
}

const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const token = get<HTMLInputElement>('token')
const camera = get<HTMLSelectElement>('camera')
const microphone = get<HTMLSelectElement>('microphone')
const record = get<HTMLButtonElement>('record')
const stop = get<HTMLButtonElement>('stop')
const tracks = get<HTMLSelectElement>('tracks')

const log = (text: string) => get('log').prepend(`${new Date().toLocaleTimeString()}  ${text}\n`)
const setState = (text: string) => void (get('state').textContent = text)
const run = (task: () => Promise<void>) => () => void task().catch((error) => log(`ERROR ${error}`))

const ALERTS: Record<Alert['type'], string> = {
  stall: 'No recording data for 12 seconds',
  interrupted: 'Recording stopped by itself',
  'disk-full': 'The disk is full, uploading from memory',
  'write-failed': 'Could not write to disk, uploading from memory',
  'read-failed': 'A saved chunk could not be read. Reload this page when you are not recording',
  'cam-dropped': 'Too much is waiting in memory, so video stopped and sound goes on',
  conflict: 'The server has different bytes for this track',
  refused: 'The server refused part of this track. The copy on this computer is kept',
  auth: 'This browser may not upload to an earlier or current session, so its files stay on this computer',
}

token.value = localStorage.getItem('token') ?? ''

interface Membership {
  sessionId: string
  participantId: string
  secret: string
}
// Every session this browser has joined, newest last. Older ones may still have uploads to send.
const memberships: Membership[] = JSON.parse(localStorage.getItem('memberships') ?? '[]')
// Takes the server has not been told to stop yet, as `{sessionId}/takes/{takeId}`.
const running = new Set<string>(JSON.parse(localStorage.getItem('running') ?? '[]'))
const saveRunning = () => localStorage.setItem('running', JSON.stringify([...running]))

async function host<T>(path: string, method = 'POST'): Promise<T> {
  const response = await fetch(`/host/api/sessions${path}`, { method, headers: { Authorization: `Bearer ${token.value}` } })
  if (!response.ok) throw Object.assign(new Error(`${response.status} ${await response.text()}`), { status: response.status })
  return response.json() as Promise<T>
}

async function newSession(): Promise<Membership> {
  const membership = await host<Membership>('')
  memberships.push(membership)
  localStorage.setItem('memberships', JSON.stringify(memberships))
  get('session').textContent = membership.sessionId
  return membership
}

/** Tells the server about every stopped take, and keeps trying while offline. */
let stopTimer: ReturnType<typeof setTimeout> | undefined
async function reportStops() {
  clearTimeout(stopTimer)
  for (const take of [...running]) {
    try {
      await host(`/${take}/stop`)
      running.delete(take)
    } catch (error) {
      // The session is gone, so there is nothing left to stop.
      if ([404, 410].includes((error as { status?: number }).status ?? 0)) running.delete(take)
      else {
        log(`Could not report Stop yet: ${error}`)
        clearTimeout(stopTimer)
        stopTimer = setTimeout(reportStops, 3000)
      }
    }
    saveRunning()
  }
}

const store = await Store.open()
const recorder = new Recorder({
  store,
  transport: httpTransport({
    base: '',
    secret: (sessionId) => memberships.find((m) => m.sessionId === sessionId)?.secret,
  }),
  clock: localClock(),
  locks: navigator.locks,
  onSeq: (trackId, seq) => log(`chunk ${seq} of ${trackId.slice(0, 8)}`),
  onAlert: (alert) => {
    log(`ALERT ${ALERTS[alert.type]} (${('trackId' in alert ? alert.trackId : alert.sessionId).slice(0, 8)})`)
    if (alert.type === 'interrupted') setState('NOT RECORDING PROPERLY: a camera or microphone stopped. Press Stop, then Record')
  },
  onTakeDone: (sessionId, takeId) => {
    log(`Take ${takeId} is uploaded`)
    store
      .deleteTake(sessionId, takeId)
      .then(listTracks)
      .catch((error) => log(`Kept the copy on this computer: ${error}`))
  },
})

let media: MediaStream | undefined
let recording = false

// The browser drops the lock whenever the page is hidden, so it is asked for again.
let wakeLock: WakeLockSentinel | undefined
let asking = false
async function keepAwake() {
  const needed = recording || recorder.pending > 0
  if (asking || document.visibilityState !== 'visible' || needed === Boolean(wakeLock && !wakeLock.released)) return
  asking = true
  try {
    if (needed) wakeLock = await navigator.wakeLock.request('screen')
    else await wakeLock?.release()
  } catch {
    // Refused, for example on low battery. The next tick asks again.
  }
  asking = false
}

async function openDevices(): Promise<MediaStream> {
  for (const track of media?.getTracks() ?? []) track.stop()
  media = await navigator.mediaDevices.getUserMedia({
    video: {
      ...(camera.value && { deviceId: { exact: camera.value } }),
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      frameRate: { ideal: 30 },
    },
    audio: {
      ...(microphone.value && { deviceId: { exact: microphone.value } }),
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
      sampleRate: { ideal: 48_000 },
    },
  })
  get<HTMLVideoElement>('preview').srcObject = media
  for (const track of media.getTracks()) log(`${track.label}: ${JSON.stringify(track.getSettings())}`)
  showLevel(media)
  const devices = await navigator.mediaDevices.enumerateDevices()
  for (const [select, kind, track] of [
    [camera, 'videoinput', media.getVideoTracks()[0]],
    [microphone, 'audioinput', media.getAudioTracks()[0]],
  ] as const) {
    select.replaceChildren(...devices.filter((d) => d.kind === kind).map((d) => new Option(d.label, d.deviceId)))
    select.value = track?.getSettings().deviceId ?? ''
  }
  return media
}

let audio: AudioContext | undefined
function showLevel(stream: MediaStream) {
  void audio?.close()
  audio = new AudioContext()
  const analyser = audio.createAnalyser()
  audio.createMediaStreamSource(stream).connect(analyser)
  const samples = new Float32Array(analyser.fftSize)
  const context = audio
  const draw = () => {
    if (context.state === 'closed') return
    analyser.getFloatTimeDomainData(samples)
    const peak = samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0)
    get<HTMLMeterElement>('level').value = Math.max(-60, 20 * Math.log10(peak || 1e-6))
    requestAnimationFrame(draw)
  }
  draw()
}

async function listTracks() {
  const all = await store.tracks()
  tracks.replaceChildren(...all.map((t) => new Option(`${t.kind}, take ${t.takeId.slice(0, 8)}`, t.trackId)))
}

function setRecording(on: boolean) {
  recording = on
  record.disabled = on
  stop.disabled = !on
  camera.disabled = microphone.disabled = on
  for (const id of ['new-session', 'finish', 'delete']) get<HTMLButtonElement>(id).disabled = on
}

record.onclick = run(async () => {
  setRecording(true)
  try {
    const live = media?.getTracks().every((t) => t.readyState === 'live')
    const stream = live && media ? media : await openDevices()
    const { sessionId, participantId } = memberships.at(-1) ?? (await newSession())
    const { takeId } = await host<{ takeId: string }>(`/${sessionId}/takes`)
    running.add(`${sessionId}/takes/${takeId}`)
    saveRunning()
    try {
      await recorder.start({ sessionId, takeId, participantId }, stream)
    } catch (error) {
      void reportStops()
      throw error
    }
    get('take').textContent = takeId
    setState('Recording')
  } catch (error) {
    setRecording(false)
    throw error
  }
  await listTracks()
})

stop.onclick = run(async () => {
  stop.disabled = true
  await recorder.stop()
  void reportStops()
  setRecording(false)
  setState('Stopped')
})

get('save').onclick = run(async () => {
  const track = (await store.tracks()).find((t) => t.trackId === tracks.value)
  if (!track) return
  const suggestedName = `${track.kind}_${track.trackId}.${track.mimeType.includes('mp4') ? 'mp4' : 'webm'}`
  const file = await window.showSaveFilePicker({ suggestedName })
  const missing = await saveCopy(store, track.trackId, await file.createWritable())
  log(`Saved ${suggestedName}${missing.length ? `, without chunks ${missing.join(', ')}` : ''}`)
})

token.onchange = () => localStorage.setItem('token', token.value)
get('new-session').onclick = run(async () => void (await newSession()))
get('finish').onclick = run(async () => {
  await host(`/${memberships.at(-1)?.sessionId}/finish`)
  log('Finished with what is there')
})
get('delete').onclick = run(async () => {
  await host(`/${memberships.at(-1)?.sessionId}`, 'DELETE')
  log("Deleted this session's files")
  await newSession()
})
camera.onchange = microphone.onchange = run(async () => void (await openDevices()))
addEventListener('beforeunload', (event) => {
  if (recording || recorder.pending > 0) event.preventDefault()
})
setInterval(() => {
  get('pending').textContent = String(recorder.pending)
  void keepAwake()
}, 250)

run(async () => {
  log(`Storage protected from cleanup: ${await navigator.storage.persist()}`)
  get('session').textContent = memberships.at(-1)?.sessionId ?? 'none'
  // A take still marked running here was cut off by a crash.
  void reportStops()
  await listTracks()
  const recovered = await recover({ store, uploader: recorder.uploader, locks: navigator.locks })
  for (const t of recovered) log(`Recovered ${t.kind} of take ${t.takeId}, last chunk ${t.lastSeq}`)
  await openDevices()
  record.disabled = false
  setState('Ready')
})()
