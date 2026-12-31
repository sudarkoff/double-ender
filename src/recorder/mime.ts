import type { Kind } from './types.ts'

const PREFERRED: Record<Kind, string[]> = {
  cam: [
    'video/mp4;codecs="avc1.640028,mp4a.40.2"',
    'video/mp4;codecs="avc1.640028,opus"',
    'video/mp4',
    'video/webm;codecs="vp9,opus"',
  ],
  mic: ['audio/webm;codecs=opus'],
}

export function pickMimeType(kind: Kind, isSupported: (type: string) => boolean): string {
  const type = PREFERRED[kind].find(isSupported)
  if (!type) throw new Error('No supported recording format')
  return type
}
