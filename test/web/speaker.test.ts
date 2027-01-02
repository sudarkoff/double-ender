import { expect, test } from 'vitest'
import { Speaker } from '../../web/lib/speaker.ts'

const QUIET = -60
const TALK = -25

/** Plays levels, ten a second, and says who is large after each part. */
function play(speaker: Speaker, seconds: number, levels: Record<string, number>): string | undefined {
  for (let i = 0; i < seconds * 10; i++) speaker.hear(new Map(Object.entries(levels)))
  return speaker.id
}
function started() {
  const speaker = new Speaker()
  play(speaker, 3, { ann: QUIET, bo: QUIET, cy: QUIET })
  return speaker
}

test('the first guest is large until someone talks', () => {
  const speaker = started()
  expect(speaker.id).toBe('ann')
  expect(play(speaker, 2, { ann: QUIET, bo: TALK, cy: QUIET })).toBe('bo')
  // While nobody talks, or only the host does, it stays.
  expect(play(speaker, 20, { ann: QUIET, bo: QUIET, cy: QUIET })).toBe('bo')
})

test('a laugh or a short yes does not change it, also when there are several', () => {
  const speaker = started()
  for (let i = 0; i < 10; i++) {
    expect(play(speaker, 0.5, { ann: TALK, bo: TALK + 5, cy: QUIET })).toBe('ann')
    expect(play(speaker, 2, { ann: TALK, bo: QUIET, cy: QUIET })).toBe('ann')
  }
})

test('short pauses between words do not count against someone', () => {
  const speaker = started()
  for (let i = 0; i < 6; i++) {
    play(speaker, 0.4, { ann: QUIET, bo: TALK, cy: QUIET })
    play(speaker, 0.1, { ann: QUIET, bo: QUIET, cy: QUIET })
  }
  expect(speaker.id).toBe('bo')
})

test('a noisy room is not someone talking', () => {
  const speaker = new Speaker()
  expect(play(speaker, 20, { ann: QUIET, bo: QUIET, cy: -35 })).toBe('ann')
  expect(play(speaker, 2, { ann: QUIET, bo: TALK, cy: -35 })).toBe('bo')
  expect(play(speaker, 2, { ann: QUIET, bo: QUIET, cy: -15 })).toBe('cy')
})

test('someone who leaves makes room, and someone new can be large', () => {
  const speaker = started()
  play(speaker, 2, { ann: QUIET, bo: TALK, cy: QUIET })
  expect(play(speaker, 0.1, { ann: QUIET, cy: QUIET })).toBe('ann')
  play(speaker, 2, { ann: QUIET, cy: QUIET, di: QUIET })
  expect(play(speaker, 2, { ann: QUIET, cy: QUIET, di: TALK })).toBe('di')
  expect(play(speaker, 0.1, {})).toBeUndefined()
})
