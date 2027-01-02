import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { type BrowserContext, chromium, expect, type Page, test as base } from '@playwright/test'
import type { R2Bucket } from '@cloudflare/workers-types'
import { getPlatformProxy } from 'wrangler'
import type { buildManifest } from '../../src/worker/manifest.ts'
import { startBucket } from '../tools/bucket.ts'

export const URL = process.env.E2E_URL ?? 'http://localhost:8799'
export const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token'
export const SECONDS = 1000

export interface TestWindow {
  testStream: MediaStream
  /** Plays a short loud beep into the microphone at this computer time. */
  beepAt(ms: number): void
  /** Plays far too loud a tone into the microphone, from now on for this long. */
  distort(seconds: number): void
}

let folder: string
let browsers: BrowserContext[]

/** Gives each test its own folder, and closes its browsers. */
export const test = base.extend<{ cleanUp: void }>({
  cleanUp: [async ({}, use, info) => {
    mkdirSync(info.outputDir, { recursive: true })
    folder = mkdtempSync(info.outputPath('run-'))
    browsers = []
    await use()
    await Promise.all(browsers.map((b) => b.close().catch(() => {})))
  }, { auto: true }],
})

/** A separate Chrome with its own profile, as on another computer. */
export async function openBrowser(name: string, profile = join(folder, name)): Promise<BrowserContext> {
  const browser = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    viewport: { width: 1280, height: 800 },
    args: [
      '--use-fake-device-for-media-stream=fps=30',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      // Web Audio runs at the pace of the speakers, and a Mac that nobody is using may stop them.
      '--disable-audio-output',
    ],
  })
  browsers.push(browser)
  await browser.addInitScript(() => {
    // On a Mac, even Chrome's fake microphone waits for system permission, so a tone stands in for it.
    const devices = navigator.mediaDevices
    const original = devices.getUserMedia.bind(devices)
    devices.getUserMedia = async (constraints) => {
      const stream = await original({ video: constraints?.video })
      const audio = new AudioContext({ sampleRate: 48_000 })
      const output = audio.createMediaStreamDestination()
      const play = (volume: number, from: number, to?: number) => {
        const tone = new OscillatorNode(audio)
        tone.connect(new GainNode(audio, { gain: volume })).connect(output)
        tone.start(from)
        if (to) tone.stop(to)
      }
      play(0.05, 0)
      const beepAt = (ms: number) => {
        const from = audio.currentTime + (ms - Date.now()) / 1000
        play(0.8, from, from + 0.2)
      }
      const distort = (seconds: number) => play(6, audio.currentTime, audio.currentTime + seconds)
      Object.assign(window, { testStream: stream, beepAt, distort })
      stream.addTrack(output.stream.getAudioTracks()[0]!)
      return stream
    }
  })
  return browser
}

/** Ends one of our browsers at once, as a crash or a power cut would. */
export async function killBrowser(name: string): Promise<void> {
  // Every process of it has its own profile folder in its command.
  execFileSync('pkill', ['-9', '-f', `user-data-dir=${join(folder, name)}`])
}

export async function openPage(browser: BrowserContext, url: string): Promise<Page> {
  const page = await browser.newPage()
  page.on('pageerror', (error) => console.error(error))
  await page.goto(url)
  return page
}

export const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name })
export const heading = (page: Page, name: string | RegExp) => expect(page.getByRole('heading', { name })).toBeVisible({ timeout: 60_000 })
export const snap = (page: Page, name: string) => page.screenshot({ path: `test-results/pages/${name}.png` })

export async function newSession(...guests: string[]) {
  const hostBrowser = await openBrowser('host')
  const host = await openPage(hostBrowser, `${URL}/host`)
  await host.getByLabel('Host token').fill(TOKEN)
  await button(host, 'Sign in').click()
  await button(host, 'New session').click()
  await host.getByLabel('What is it about?').fill('Automatic test, please don’t open')
  await host.getByLabel(/Who are your guests/).fill(guests.join(', '))
  await host.getByLabel(/Your name/).fill('George')
  await button(host, 'Create session').click()
  await host.waitForURL(/\/host\/.+/)
  const sessionId = host.url().split('/').pop()!
  const links = await host.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('link:')).map((k) => localStorage.getItem(k)!))
  return { hostBrowser, host, sessionId, links }
}

/** From the page with the links into the call. Without guests there are no links. */
export async function joinAsHost(host: Page) {
  const setUp = button(host, 'Set up camera and mic')
  await expect(setUp.or(button(host, 'Join'))).toBeVisible()
  if (await setUp.isVisible()) await setUp.click()
  await button(host, 'Join').click()
}

export async function agree(guest: Page) {
  await guest.getByRole('checkbox').check()
  await button(guest, 'Turn on camera and mic').click()
}

/** Changes a browser before any page of a call opens in it. */
type Prepare = (browser: BrowserContext) => Promise<void>

export async function joinAsGuest(browser: string, link: string, prepare?: Prepare, profile?: string) {
  const guestBrowser = await openBrowser(browser, profile)
  await prepare?.(guestBrowser)
  const guest = await openPage(guestBrowser, link)
  await agree(guest)
  await button(guest, 'Join George').click()
  await heading(guest, 'You’re in, not recording yet')
  return { guestBrowser, guest }
}

/** Both people are in the call. */
export async function startCall(prepare?: Prepare) {
  const { hostBrowser, host, sessionId, links: [link] } = await newSession('Sam')
  if (prepare) {
    await prepare(hostBrowser)
    await host.reload()
  }
  await joinAsHost(host)
  const { guestBrowser, guest } = await joinAsGuest('guest', link!, prepare)
  await expect(host.locator('.people li').filter({ hasText: 'Sam' })).toContainText('Ready')
  return { hostBrowser, host, guestBrowser, guest, sessionId, link: link! }
}

export async function record(host: Page, ...others: Page[]) {
  await button(host, 'Record').click()
  for (const page of [host, ...others]) await heading(page, 'Recording')
}

/** Ends the call from the calm screen and waits until everything is in. */
/** The button moves into the band after a take, maybe just when it should be clicked. */
export const endCall = (host: Page) => expect(() => button(host, 'End the call').click({ timeout: 2000 })).toPass({ timeout: 60_000 })

export async function end(host: Page, guest: Page) {
  await endCall(host)
  await heading(guest, /All done/)
  await heading(host, 'Everything is here')
}

/** Copies the local bucket to a stand-in for R2's S3 address, which is what the real tool talks to. */
async function openBucket() {
  if (process.env.E2E_URL) return { env: process.env as Record<string, string>, close: () => {} }
  const local = await getPlatformProxy<{ BUCKET: R2Bucket }>({ persist: { path: 'test-results/.wrangler-state/v3' } })
  const objects = new Map<string, Buffer>()
  try {
    let cursor: string | undefined
    do {
      const page = await local.env.BUCKET.list({ cursor })
      for (const { key } of page.objects) {
        const object = await local.env.BUCKET.get(key)
        if (object) objects.set(key, Buffer.from(await object.arrayBuffer()))
      }
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
  } finally {
    await local.dispose()
  }
  return startBucket(objects)
}

async function tool(args: string[], env: Record<string, string>): Promise<string> {
  const { stdout } = await promisify(execFile)('tools/fetch-take', args, { env: { PATH: process.env.PATH, ...env } })
  return stdout
}

/** Waits until this many takes of the session have a manifest, then downloads them with the real tool. */
export async function fetchTakes(sessionId: string, count = 1) {
  for (let attempt = 1; ; attempt++) {
    const bucket = await openBucket()
    try {
      const keys = (await tool([], bucket.env)).split('\n').filter((l) => l.includes(sessionId)).map((l) => l.split(' ')[0]!)
      if (keys.length === count) {
        const takes = await Promise.all(keys.map(async (key, i) => {
          const out = join(folder, `take-${i}`)
          const report = await tool([key, '--out', out], bucket.env)
          const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as ReturnType<typeof buildManifest>
          const tracks = (person: string, kind: 'cam' | 'mic') => {
            const { id } = manifest.participants.find((p) => p.name === person)!
            return manifest.tracks
              .filter((t) => t.participantId === id && t.kind === kind)
              .sort((a, b) => a.startedAtMs! - b.startedAtMs!)
              // The tool prints the name of the file each track went to.
              .map((t) => ({ ...t, file: join(out, report.split('\n').find((l) => l.includes(t.id))!.split(':')[0]!) }))
          }
          return { report, manifest, tracks }
        }))
        return takes.sort((a, b) => a.manifest.recordPressedAtMs - b.manifest.recordPressedAtMs)
      }
    } finally {
      bucket.close()
    }
    if (attempt === 15) throw new Error(`Not ${count} manifests for ${sessionId}`)
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' })
export const probe = (entries: string, file: string) =>
  execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim()

/** Converts as the spec says, then measures. Joined recordings carry no duration of their own. */
export function convert(cam: string, mic: string) {
  const mov = join(folder, 'cam_cfr.mov')
  const wav = join(folder, 'mic.wav')
  ffmpeg('-i', cam, '-vf', 'fps=30', '-c:v', 'h264_videotoolbox', '-b:v', '20M', '-c:a', 'pcm_s24le', mov)
  ffmpeg('-i', mic, '-ar', '48000', '-c:a', 'pcm_s24le', wav)
  return [mov, wav].map((file) => Number(probe('format=duration', file)))
}

/** Server time of the beep, worked out from the file the way an editor would. */
export function beepTime(track: { file: string; startedAtMs: number | null }): number {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', track.file, '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { maxBuffer: 1 << 28 })
  for (let i = 0; i + 1 < pcm.length; i += 2) if (Math.abs(pcm.readInt16LE(i)) > 13_000) return track.startedAtMs! + i / 96
  throw new Error(`No beep in ${track.file}`)
}
