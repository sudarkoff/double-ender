import { FOUND_KINDS, MAX_FOUND, type ToServer } from '../shared/protocol.ts'

const MAX_LENGTH = 4096
const isId = (value: unknown) => typeof value === 'string' && /^[\w:.-]{1,200}$/.test(value)
const COMMANDS = ['start', 'stop', 'end', 'reopen']
const TROUBLES = ['stall', 'interrupted', 'disk-full', 'write-failed', 'read-failed', 'cam-dropped', 'conflict', 'refused', 'auth', 'slow-camera', 'struggling']

function isFound(value: unknown): boolean {
  const f = Object(value) as Record<string, unknown>
  return (FOUND_KINDS as readonly unknown[]).includes(f.kind) && [f.startMs, f.endMs, f.seconds].every(Number.isFinite) && typeof f.isOpen === 'boolean' && typeof f.isSerious === 'boolean'
}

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
    (m.type === 'found' && isId(m.takeId) && isId(m.trackId) && Array.isArray(m.found) && m.found.length <= FOUND_KINDS.length * MAX_FOUND && m.found.every(isFound)) ||
    (m.type === 'checked' && isId(m.takeId)) ||
    (m.type === 'fine' && isId(m.moment)) ||
    COMMANDS.includes(m.type as string)
  return valid ? (m as ToServer) : undefined
}
