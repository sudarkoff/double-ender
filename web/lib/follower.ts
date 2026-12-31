import type { Recorder, ServerClock } from '../../src/recorder/index.ts'
import type { SessionState } from '../../src/shared/protocol.ts'

interface Options {
  recorder: Pick<Recorder, 'start' | 'stop'>
  clock: ServerClock
  /** The camera and microphone, once this person has joined with them. */
  media(): MediaStream | null
  /** False if a camera or microphone has died. Chrome would record the other one alone and say nothing. */
  isLive(media: MediaStream): boolean
  /** The take being recorded now, if any. */
  onChange(takeId: string | null): void
  onError(error: unknown): void
}

/** Starts and stops the recorder to match the session, one step at a time. */
export class Follower {
  readonly #o: Options
  #state: SessionState | undefined
  #current: string | null = null
  /** The take that could not be started. */
  #failed: string | null = null
  #left = false
  #work: Promise<void> = Promise.resolve()

  constructor(options: Options) {
    this.#o = options
  }

  update(state: SessionState): Promise<void> {
    this.#state = state
    return this.#follow()
  }

  /** Call it when the camera and microphone were opened. It also tries a failed start again. */
  devicesChanged(): Promise<void> {
    this.#failed = null
    return this.#follow()
  }

  /** Stops because another page takes over, and follows no more. */
  leave(): Promise<void> {
    this.#left = true
    return this.#follow()
  }

  /** The person was let in again, and the session starts afresh for them. */
  comeBack(): void {
    this.#left = false
    this.#state = undefined
    this.#failed = null
  }

  #follow(): Promise<void> {
    this.#work = this.#work.then(() => this.#catchUp()).catch((error) => this.#o.onError(error))
    return this.#work
  }

  #wanted(): string | null {
    return this.#left || !this.#o.media() ? null : (this.#state?.take?.id ?? null)
  }

  async #catchUp(): Promise<void> {
    while (this.#wanted() !== this.#current) {
      if (this.#current) {
        this.#current = null
        try {
          await this.#o.recorder.stop(this.#left ? 'interrupted' : 'stopped')
        } finally {
          this.#o.onChange(null)
        }
        continue
      }
      await this.#o.clock.synced
      // Things may have changed during the wait.
      const takeId = this.#wanted()
      const media = this.#o.media()
      if (!takeId || !media || !this.#state || takeId === this.#failed || !this.#o.isLive(media)) return
      const { sessionId, you } = this.#state
      try {
        await this.#o.recorder.start({ sessionId, takeId, participantId: you }, media)
      } catch (error) {
        this.#failed = takeId
        throw error
      }
      this.#current = takeId
      this.#o.onChange(takeId)
    }
  }
}
