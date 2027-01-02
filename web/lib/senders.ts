const connections = new Set<RTCPeerConnection>()

/** Remembers the connections that are made from now on. The SDK keeps them to itself. */
export function watchConnections(): void {
  const Original = globalThis.RTCPeerConnection
  // The call itself doesn't need this.
  if (!Original) return
  globalThis.RTCPeerConnection = class extends Original {
    constructor(configuration?: RTCConfiguration) {
      super(configuration)
      connections.add(this)
    }
  }
}

/** What sends this track to the others. */
export function senderOf(track: MediaStreamTrack): RTCRtpSender | undefined {
  for (const connection of connections) {
    if (connection.connectionState === 'closed') {
      connections.delete(connection)
      continue
    }
    const sender = connection.getSenders().find((s) => s.track?.id === track.id)
    if (sender) return sender
  }
  return undefined
}
