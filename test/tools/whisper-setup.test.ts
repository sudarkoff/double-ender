import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

/** Runs the Whisper setup with only the commands that macOS has, plus the named ones. */
function setup(args: string[], commands: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'new-mac-'))
  const bin = join(home, 'homebrew/bin')
  mkdirSync(bin, { recursive: true })
  for (const [name, script] of Object.entries(commands)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const { status, stdout, stderr } = spawnSync('/bin/bash', ['skills/edit-short/scripts/setup.sh', ...args], {
    encoding: 'utf8',
    env: { HOME: home, EDIT_SHORT_HOME: join(home, 'whisper'), HOMEBREW_PREFIX: join(home, 'homebrew'), PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  })
  return { status, text: stdout + stderr }
}

describe.runIf(process.platform === 'darwin' && process.arch === 'arm64')('Whisper setup on a new Mac', () => {
  test('names everything that is missing at once, with one command, and how to get Homebrew', () => {
    for (const args of [['--transcribe-only', '--check'], ['--transcribe-only']]) {
      const { status, text } = setup(args)
      expect(status).toBe(1)
      expect(text).toContain('brew install ffmpeg python@3.12')
      expect(text).toContain('https://brew.sh')
    }
  })

  test('asks for the ffmpeg that draws captions only when shorts are wanted', () => {
    expect(setup(['--check']).text).toContain('brew install ffmpeg-full python@3.12')
  })

  test('gives the full path to a brew that this terminal does not know yet', () => {
    expect(setup(['--transcribe-only', '--check'], { brew: 'exit 0' }).text).toMatch(/run: \/\S+\/homebrew\/bin\/brew install ffmpeg python@3\.12/)
  })

  test('finds what Homebrew installed in a terminal that was open before', () => {
    const { text } = setup(['--transcribe-only', '--check'], { brew: 'exit 0', ffmpeg: 'exit 0', ffprobe: 'exit 0', 'python3.12': 'exit 0' })
    expect(text).not.toContain('brew')
    expect(text).toContain('the speech model')
  })
})
