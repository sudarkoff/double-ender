export interface Devices {
  camera?: string
  microphone?: string
  headphones: boolean
}

/** Raw sound for the recording. Only someone without headphones needs echo cancellation. */
export function constraints({ camera, microphone, headphones }: Devices) {
  return {
    video: {
      ...(camera && { deviceId: { exact: camera } }),
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      frameRate: { ideal: 30 },
    },
    audio: {
      ...(microphone && { deviceId: { exact: microphone } }),
      echoCancellation: !headphones,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
      sampleRate: { ideal: 48_000 },
    },
  }
}

export type Level = 'silent' | 'quiet' | 'good' | 'loud'
export function levelHint(peakDb: number): Level {
  if (peakDb < -60) return 'silent'
  if (peakDb < -30) return 'quiet'
  return peakDb > -3 ? 'loud' : 'good'
}

/** Whether both sides carry the same sound. Undefined while it is too quiet to say. */
export function areSame(left: Float32Array, right: Float32Array): boolean | undefined {
  let [sound, difference] = [0, 0]
  left.forEach((l, i) => {
    sound += l ** 2 + right[i]! ** 2
    difference += (l - right[i]!) ** 2
  })
  if (sound / left.length < 1e-5) return undefined
  return difference < sound / 1000
}

export interface Sound {
  /** The loudest moment of the last two seconds on the left and on the right, in dB. */
  peaks: [left: number, right: number]
  /** The microphone has two channels. */
  isPair: boolean
  /** Both sides carry the same sound. It stays as it was while it is too quiet to tell. */
  isSame: boolean
}

/** Calls back ten times a second. Returns a way to stop it. */
export function watchLevel(stream: MediaStream, onLevel: (sound: Sound) => void): () => void {
  const context = new AudioContext()
  const splitter = new ChannelSplitterNode(context, { numberOfOutputs: 2 })
  context.createMediaStreamSource(stream).connect(splitter)
  type Side = { analyser: AnalyserNode; samples: Float32Array<ArrayBuffer>; recent: number[] }
  const sides = [0, 1].map((channel) => {
    const analyser = new AnalyserNode(context, { fftSize: 8192 })
    splitter.connect(analyser, channel)
    return { analyser, samples: new Float32Array(analyser.fftSize), recent: [] as number[] }
  }) as [Side, Side]
  const [left, right] = sides
  // Safari doesn't say how many channels there are. A missing one is exactly zero.
  let isPair = stream.getAudioTracks()[0]?.getSettings().channelCount === 2
  let isSame = false
  /** How often in a row it was the other way. Only a second of it counts, so that the note doesn't flicker. */
  let changes = 0
  const timer = setInterval(() => {
    // Chrome keeps it paused until the person has clicked something.
    if (context.state === 'suspended') return void context.resume()
    const peaks = sides.map(({ analyser, samples, recent }) => {
      analyser.getFloatTimeDomainData(samples)
      recent.push(samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0))
      if (recent.length > 20) recent.shift()
      return 20 * Math.log10(Math.max(...recent, 1e-6))
    }) as Sound['peaks']
    isPair ||= right.recent.at(-1)! > 0
    const now = areSame(left.samples, right.samples)
    if (now === isSame) changes = 0
    else if (now !== undefined && ++changes >= 10) [isSame, changes] = [now, 0]
    onLevel({ peaks, isPair, isSame })
  }, 100)
  return () => {
    clearInterval(timer)
    void context.close()
  }
}
