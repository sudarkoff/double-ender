import type { ToServer } from '../shared/protocol.ts'

const MAX_LENGTH = 4096
const COMMANDS = ['start', 'stop', 'end', 'reopen']
const TROUBLES = ['stall', 'interrupted', 'disk-full', 'write-failed', 'read-failed', 'cam-dropped', 'conflict', 'refused', 'auth', 'slow-camera']

/** Reads what a browser sent, or nothing if it isn't a message we know. */
export function readMessage(data: string | ArrayBuffer): ToServer | undefined {
  if (typeof data !== 'string' || data.length > MAX_LENGTH) return undefined
  let m: Record<string, unknown>
  try {
    m = Object(JSON.parse(data))
  } catch {
    return undefined
  }
  const valid =
    (m.type === 'ping' && Number.isFinite(m.sentAt)) ||
    (m.type === 'ready' && typeof m.ready === 'boolean' && typeof m.headphones === 'boolean') ||
    (m.type === 'seq' && typeof m.trackId === 'string' && typeof m.seq === 'number') ||
    (m.type === 'trouble' && (m.trouble === null || TROUBLES.includes(m.trouble as string))) ||
    COMMANDS.includes(m.type as string)
  return valid ? (m as ToServer) : undefined
}
