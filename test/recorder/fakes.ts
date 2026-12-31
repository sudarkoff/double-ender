/** Stands in for the browser's MediaRecorder. Tests drive it with begin(), data() and die(). */
export class FakeMediaRecorder extends EventTarget {
  state: RecordingState = 'inactive'
  timeslice: number | undefined
  /** Delivered by stop(), like the browser's last slice. */
  tail = ''
  readonly stream: MediaStream
  readonly options: MediaRecorderOptions
  readonly mimeType: string

  constructor(stream: MediaStream, options: MediaRecorderOptions) {
    super()
    this.stream = stream
    this.options = options
    this.mimeType = `${options.mimeType};actual`
  }

  start(timeslice?: number) {
    this.timeslice = timeslice
    this.state = 'recording'
  }
  begin() {
    this.dispatchEvent(new Event('start'))
  }
  data(content: string | Uint8Array<ArrayBuffer>) {
    this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob([content]) }))
  }
  stop() {
    if (this.state === 'inactive') throw new DOMException('inactive', 'InvalidStateError')
    this.die()
  }
  die() {
    this.state = 'inactive'
    this.data(this.tail)
    this.dispatchEvent(new Event('stop'))
  }
}

export class FakeTrack extends EventTarget {
  readonly kind: string
  constructor(kind: string) {
    super()
    this.kind = kind
  }
  getSettings() {
    return { fake: this.kind }
  }
  unplug() {
    this.dispatchEvent(new Event('ended'))
  }
}

export class FakeStream {
  readonly tracks: FakeTrack[]
  constructor(tracks: FakeTrack[] = [new FakeTrack('video'), new FakeTrack('audio')]) {
    this.tracks = tracks
  }
  getTracks() {
    return this.tracks
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio')
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video')
  }
}

/** Lets real async work, such as hashing, finish while timers are fake. */
/** Lets everything that is under way in this thread finish. */
export async function turns(count = 20) {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** Some tests stop the clock. */
const realNow = performance.now.bind(performance)

/** Also waits for hashing, which happens on another thread and can take a while on a busy computer. */
export async function settle() {
  const until = realNow() + 15
  do await turns()
  while (realNow() < until)
}
