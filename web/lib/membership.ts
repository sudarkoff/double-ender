/** What this browser remembers about one person in one session. */
export interface Membership {
  sessionId: string
  participantId: string
  secret: string
  role: 'host' | 'guest'
  hostName?: string
  guestName?: string
  camera?: string
  microphone?: string
  headphones?: boolean
  /** They pressed Join, so a reload goes straight back in. */
  inCall?: boolean
}

const PREFIX = 'member:'

export function saveMembership(m: Membership): void {
  localStorage.setItem(PREFIX + m.participantId, JSON.stringify(m))
}

export function forgetMembership(m: Membership): void {
  localStorage.removeItem(PREFIX + m.participantId)
}

export function findMembership(sessionId: string, role: Membership['role'], participantId?: string): Membership | undefined {
  return Object.keys(localStorage)
    .filter((key) => key.startsWith(PREFIX))
    .map((key) => JSON.parse(localStorage.getItem(key)!) as Membership)
    .find((m) => m.sessionId === sessionId && m.role === role && (!participantId || m.participantId === participantId))
}

export function secretOf(participantId: string): string | undefined {
  const saved = localStorage.getItem(PREFIX + participantId)
  return saved ? (JSON.parse(saved) as Membership).secret : undefined
}
