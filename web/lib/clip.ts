import { type Block, readBlocks, readHeader } from '../../src/recorder/webm.ts'
import type { ClipTrack } from '../../src/shared/protocol.ts'
import type { LiveCall } from './live.ts'
import { decode } from './sound.ts'

const RATE = 48_000

/** Where the host's page gets the recorded sound from. */
export interface ClipSource {
  tracks(fromMs: number, toMs: number): Promise<ClipTrack[]>
  piece(trackId: string, seq: number): Promise<ArrayBuffer>
}

/** Part of it is still on somebody's computer. */
export class NotHereYet extends Error {}

const concat = async (parts: ArrayBuffer[]) => new Uint8Array(await new Blob(parts).arrayBuffer())

/** The packets of a track from this time, by server time. */
export function cut(blocks: Block[], startedAtMs: number, fromMs: number, toMs: number): { ms: number; data: Uint8Array }[] {
  return blocks.flatMap(({ ms, data }) => (ms !== undefined && startedAtMs + ms >= fromMs && startedAtMs + ms < toMs ? [{ ms, data }] : []))
}

/** What these people said, as it was recorded, or everyone if nobody is named. */
export async function loadClip(source: ClipSource, fromMs: number, toMs: number, participantId?: string): Promise<AudioBuffer> {
  const tracks = (await source.tracks(fromMs, toMs)).filter((t) => participantId === undefined || t.participantId === participantId)
  if (tracks.length === 0 || tracks.some((t) => !t.isComplete)) throw new NotHereYet()
  const mix = new OfflineAudioContext(2, Math.ceil(((toMs - fromMs) / 1000) * RATE), RATE)
  await Promise.all(tracks.map(async ({ trackId, startedAtMs, seqs }) => {
    const [first, ...pieces] = await Promise.all([0, ...seqs].map((seq) => source.piece(trackId, seq)))
    const header = readHeader(new Uint8Array(first!))
    const blocks = cut(readBlocks(await concat(pieces)), startedAtMs, fromMs, toMs)
    const buffer = header && blocks.length > 0 ? await decode(header, blocks) : undefined
    if (!buffer) return
    const player = new AudioBufferSourceNode(mix, { buffer })
    player.connect(mix.destination)
    player.start((startedAtMs + blocks[0]!.ms - fromMs) / 1000)
  }))
  return mix.startRendering()
}

/** Plays a clip here, and to everyone in the call if `live` is given. They hear the microphone along with it. */
export function playClip(buffer: AudioBuffer, onEnd: () => void, live?: { call: LiveCall; microphone: MediaStreamTrack }): () => void {
  const context = new AudioContext()
  const player = new AudioBufferSourceNode(context, { buffer })
  player.connect(context.destination)
  let isOver = false
  const stop = () => {
    if (isOver) return
    isOver = true
    // At once, because a take may be about to start. Giving the microphone back can take a while.
    player.disconnect()
    // The microphone is back in the call before this sound goes away.
    void (live?.call.useSound(null) ?? Promise.resolve()).catch(console.error).finally(() => context.close())
    onEnd()
  }
  player.onended = stop
  const start = async () => {
    if (live) {
      const both = context.createMediaStreamDestination()
      player.connect(both)
      context.createMediaStreamSource(new MediaStream([live.microphone])).connect(both)
      await live.call.useSound(both.stream.getAudioTracks()[0]!)
    }
    if (!isOver) player.start()
  }
  start().catch((error) => {
    console.error(error)
    stop()
  })
  return stop
}
