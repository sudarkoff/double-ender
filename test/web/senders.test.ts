import { expect, test, vi } from 'vitest'
import { senderOf, watchConnections } from '../../web/lib/senders.ts'

test('it finds what sends a track, also after the SDK made a new connection for it', () => {
  const track = { id: 'camera' } as MediaStreamTrack
  class Connection {
    connectionState = 'connected'
    sender = { track }
    getSenders = () => [this.sender]
  }
  vi.stubGlobal('RTCPeerConnection', Connection)
  watchConnections()
  const first = new RTCPeerConnection() as unknown as Connection
  expect(senderOf(track)).toBe(first.sender)
  first.connectionState = 'closed'
  expect(senderOf(track)).toBeUndefined()
  const second = new RTCPeerConnection() as unknown as Connection
  expect(senderOf(track)).toBe(second.sender)
  expect(senderOf({ id: 'other' } as MediaStreamTrack)).toBeUndefined()
  vi.unstubAllGlobals()
})
