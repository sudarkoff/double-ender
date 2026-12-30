// A throwaway page that drives the recorder for build step 1.
import { type Alert, Recorder, recover, saveCopy, Store } from '../src/recorder/index.ts'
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
  'cam-dropped': 'Too much is waiting in memory, so video stopped and sound goes on',
  conflict: 'The server has different bytes for this track',
  auth: 'The token was refused. Correct it to go on uploading',
}

token.value = localStorage.getItem('token') ?? ''

const store = await Store.open()
const recorder = new Recorder({
  store,
  transport: httpTransport({ base: '', token: () => token.value }),
  clock: () => performance.timeOrigin + performance.now(),
  locks: navigator.locks,
  onSeq: (trackId, seq) => log(`chunk ${seq} of ${trackId.slice(0, 8)}`),
  onAlert: (alert) => log(`ALERT ${ALERTS[alert.type]}${'trackId' in alert ? ` (${alert.trackId.slice(0, 8)})` : ''}`),
  onTakeDone: (sessionId, takeId) => {
    log(`Take ${takeId} is uploaded`)
    void store.deleteTake(sessionId, takeId).then(listTracks)
  },
})

let media: MediaStream | undefined
let recording = false
let wakeLock: WakeLockSentinel | undefined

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
}

record.onclick = run(async () => {
  setRecording(true)
  try {
    const live = media?.getTracks().every((t) => t.readyState === 'live')
    const stream = live && media ? media : await openDevices()
    const takeId = crypto.randomUUID()
    await recorder.start({ sessionId: 'step1', takeId, participantId: 'p1' }, stream)
    get('take').textContent = takeId
    setState('Recording')
    await listTracks()
    wakeLock = await navigator.wakeLock.request('screen').catch(() => undefined)
  } catch (error) {
    setRecording(false)
    throw error
  }
})

stop.onclick = run(async () => {
  stop.disabled = true
  await recorder.stop()
  await wakeLock?.release()
  setRecording(false)
  setState('Stopped')
})

get('save').onclick = run(async () => {
  const track = (await store.tracks()).find((t) => t.trackId === tracks.value)
  if (!track) return
  const suggestedName = `${track.kind}_${track.trackId}.${track.mimeType.includes('mp4') ? 'mp4' : 'webm'}`
  const file = await window.showSaveFilePicker({ suggestedName })
  await saveCopy(store, track.trackId, await file.createWritable())
  log(`Saved ${suggestedName}`)
})

token.onchange = () => {
  localStorage.setItem('token', token.value)
  recorder.uploader.resume()
}
camera.onchange = microphone.onchange = run(async () => void (await openDevices()))
addEventListener('beforeunload', (event) => {
  if (recording || recorder.uploader.pending > 0) event.preventDefault()
})
setInterval(() => void (get('pending').textContent = String(recorder.uploader.pending)), 250)

run(async () => {
  log(`Storage protected from cleanup: ${await navigator.storage.persist()}`)
  const recovered = await recover({ store, uploader: recorder.uploader, locks: navigator.locks })
  for (const t of recovered) log(`Recovered ${t.kind} of take ${t.takeId}, last chunk ${t.lastSeq}`)
  await listTracks()
  await openDevices()
  record.disabled = false
  setState('Ready')
})()
