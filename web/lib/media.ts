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

/** Calls back ten times a second with the loudest moment of the last two seconds. Returns a way to stop it. */
export function watchLevel(stream: MediaStream, onLevel: (peakDb: number) => void): () => void {
  const context = new AudioContext()
  const analyser = context.createAnalyser()
  analyser.fftSize = 8192
  context.createMediaStreamSource(stream).connect(analyser)
  const samples = new Float32Array(analyser.fftSize)
  const recent: number[] = []
  const timer = setInterval(() => {
    // Chrome keeps it paused until the person has clicked something.
    if (context.state === 'suspended') return void context.resume()
    analyser.getFloatTimeDomainData(samples)
    recent.push(samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0))
    if (recent.length > 20) recent.shift()
    onLevel(20 * Math.log10(Math.max(...recent, 1e-6)))
  }, 100)
  return () => {
    clearInterval(timer)
    void context.close()
  }
}
