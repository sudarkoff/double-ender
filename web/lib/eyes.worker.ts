import { type KeyPicture, KeyPictures, type PictureConfig } from '../../src/recorder/keys.ts'
import type { Answer, Question } from './eyes.ts'
import { type Gray, LONG_SIDE, type Look, look, shrink, toGray } from './look.ts'

interface Track {
  keys: KeyPictures
  before?: Gray
}

const tracks = new Map<string, Track>()
const canvas = new OffscreenCanvas(1, 1)
const context = canvas.getContext('2d', { willReadFrequently: true })!

/** One decoder for as long as the description stays the same. */
let decoder: VideoDecoder | undefined
let config: PictureConfig | undefined
let onPicture: (frame: VideoFrame) => void = (frame) => frame.close()

async function decode(key: KeyPicture): Promise<VideoFrame | undefined> {
  if (decoder?.state !== 'configured' || config !== key.config) {
    if (decoder && decoder.state !== 'closed') decoder.close()
    decoder = new VideoDecoder({ output: (frame) => onPicture(frame), error: console.warn })
    decoder.configure({ ...key.config, optimizeForLatency: true })
    config = key.config
  }
  let picture: VideoFrame | undefined
  onPicture = (frame) => {
    picture?.close()
    picture = frame
  }
  decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data: key.data }))
  await decoder.flush()
  return picture
}

async function lookAt(track: Track, key: KeyPicture): Promise<Look | undefined> {
  const frame = await decode(key)
  if (!frame) return undefined
  const scale = LONG_SIDE / Math.max(frame.displayWidth, frame.displayHeight)
  const [width, height] = [Math.round(frame.displayWidth * scale), Math.round(frame.displayHeight * scale)]
  if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height })
  context.drawImage(frame, 0, 0, width, height)
  frame.close()
  const gray = toGray(context.getImageData(0, 0, width, height).data, width, height)
  const small = shrink(gray)
  const seen = look(gray, small, track.before)
  track.before = small
  return seen
}

async function answer({ id, trackId, bytes, isLooking }: Question): Promise<Answer> {
  if (!bytes) {
    tracks.delete(trackId)
    return { id }
  }
  let track = tracks.get(trackId)
  if (!track) tracks.set(trackId, (track = { keys: new KeyPictures() }))
  // Every byte has to be read, also when nobody looks at the picture.
  const key = track.keys.add(bytes)
  return { id, look: key && isLooking ? await lookAt(track, key) : undefined }
}

let last: Promise<void> = Promise.resolve()
self.onmessage = ({ data }: MessageEvent<Question>) => {
  last = last.then(async () => {
    const reply = await answer(data).catch((error): Answer => {
      console.warn(error)
      return { id: data.id }
    })
    self.postMessage(reply)
  })
}
