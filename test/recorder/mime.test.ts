import { expect, test } from 'vitest'
import { pickMimeType } from '../../src/recorder/mime.ts'

const only = (...ok: string[]) => (t: string) => ok.includes(t)

test('cam prefers H.264 with AAC, then Opus, then any MP4, then VP9 WebM', () => {
  expect(pickMimeType('cam', () => true)).toBe('video/mp4;codecs="avc1.640028,mp4a.40.2"')
  expect(pickMimeType('cam', only('video/mp4;codecs="avc1.640028,opus"', 'video/mp4'))).toBe('video/mp4;codecs="avc1.640028,opus"')
  expect(pickMimeType('cam', only('video/mp4', 'video/webm;codecs="vp9,opus"'))).toBe('video/mp4')
  expect(pickMimeType('cam', only('video/webm;codecs="vp9,opus"'))).toBe('video/webm;codecs="vp9,opus"')
})

test('mic uses Opus in WebM', () => {
  expect(pickMimeType('mic', () => true)).toBe('audio/webm;codecs=opus')
})

test('an unsupported browser gets a clear error', () => {
  expect(() => pickMimeType('cam', () => false)).toThrow('No supported recording format')
})
