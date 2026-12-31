import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { type BrowserContext, chromium, expect, type Page, test } from '@playwright/test'
import type { R2Bucket } from '@cloudflare/workers-types'
import { getPlatformProxy } from 'wrangler'
import type { buildManifest } from '../../src/worker/manifest.ts'
import { startBucket } from '../tools/bucket.ts'

const URL = process.env.E2E_URL ?? 'http://localhost:8799'
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token'
const SECONDS = 1000

interface TestWindow {
  testStream: MediaStream
  /** Plays a short loud beep into the microphone at this computer time. */
  beepAt(ms: number): void
}

let folder: string
let browsers: BrowserContext[]

test.beforeEach(({}, info) => {
  mkdirSync(info.outputDir, { recursive: true })
  folder = mkdtempSync(info.outputPath('run-'))
  browsers = []
})
test.afterEach(() => Promise.all(browsers.map((b) => b.close())))

/** A separate Chrome with its own profile, as on another computer. */
async function openBrowser(name: string): Promise<BrowserContext> {
  const browser = await chromium.launchPersistentContext(join(folder, name), {
    channel: 'chrome',
    viewport: { width: 1280, height: 800 },
    args: [
      '--use-fake-device-for-media-stream=fps=30',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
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
      Object.assign(window, { testStream: stream, beepAt })
      stream.addTrack(output.stream.getAudioTracks()[0]!)
      return stream
    }
  })
  return browser
}

async function openPage(browser: BrowserContext, url: string): Promise<Page> {
  const page = await browser.newPage()
  page.on('pageerror', (error) => console.error(error))
  await page.goto(url)
  return page
}

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name })
const heading = (page: Page, name: string | RegExp) => expect(page.getByRole('heading', { name })).toBeVisible({ timeout: 60_000 })
const snap = (page: Page, name: string) => page.screenshot({ path: `test-results/pages/${name}.png` })

async function newSession() {
  const hostBrowser = await openBrowser('host')
  const host = await openPage(hostBrowser, `${URL}/host`)
  await host.getByLabel('Host token').fill(TOKEN)
  await button(host, 'Sign in').click()
  await button(host, 'New session').click()
  await host.getByLabel('What is it about?').fill('Sam, on running a team')
  await host.getByLabel(/Who are your guests/).fill('Sam')
  await host.getByLabel(/Your name/).fill('George')
  await button(host, 'Create session').click()
  await host.waitForURL(/\/host\/.+/)
  const sessionId = host.url().split('/').pop()!
  const link = await host.evaluate(() => localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith('link:'))!)!)
  return { hostBrowser, host, sessionId, link }
}

async function agree(guest: Page) {
  await guest.getByRole('checkbox').check()
  await button(guest, 'Turn on camera and mic').click()
}

/** Both people are in the call. */
async function startCall() {
  const { hostBrowser, host, sessionId, link } = await newSession()
  await button(host, 'Join').click()
  const guestBrowser = await openBrowser('guest')
  const guest = await openPage(guestBrowser, link)
  await agree(guest)
  await button(guest, 'Join George').click()
  await heading(guest, 'You’re in, not recording yet')
  await expect(host.locator('.people li').filter({ hasText: 'Sam' })).toContainText('Ready')
  return { hostBrowser, host, guestBrowser, guest, sessionId, link }
}

async function record(host: Page, ...others: Page[]) {
  await button(host, 'Record').click()
  for (const page of [host, ...others]) await heading(page, 'Recording')
}

/** Ends the call from the calm screen and waits until everything is in. */
async function end(host: Page, guest: Page) {
  await button(host, 'End the call').click()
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
async function fetchTakes(sessionId: string, count = 1) {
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
const probe = (entries: string, file: string) =>
  execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim()

/** Converts as the spec says, then measures. Joined recordings carry no duration of their own. */
function convert(cam: string, mic: string) {
  const mov = join(folder, 'cam_cfr.mov')
  const wav = join(folder, 'mic.wav')
  ffmpeg('-i', cam, '-vf', 'fps=30', '-c:v', 'h264_videotoolbox', '-b:v', '20M', '-c:a', 'pcm_s24le', mov)
  ffmpeg('-i', mic, '-ar', '48000', '-c:a', 'pcm_s24le', wav)
  return [mov, wav].map((file) => Number(probe('format=duration', file)))
}

/** Server time of the beep, worked out from the file the way an editor would. */
function beepTime(track: { file: string; startedAtMs: number | null }): number {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', track.file, '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { maxBuffer: 1 << 28 })
  for (let i = 0; i + 1 < pcm.length; i += 2) if (Math.abs(pcm.readInt16LE(i)) > 13_000) return track.startedAtMs! + i / 96
  throw new Error(`No beep in ${track.file}`)
}

test('two people, two takes, from a new session to all done', async () => {
  const { host, guest, sessionId } = await startCall()
  await snap(host, 'host-ready')
  await snap(guest, 'guest-waiting')
  await record(host, guest)
  await host.waitForTimeout(3 * SECONDS)
  const beep = Date.now() + 2 * SECONDS
  for (const page of [host, guest]) await page.evaluate((ms) => (window as unknown as TestWindow).beepAt(ms), beep)
  await host.waitForTimeout(12 * SECONDS)
  await snap(host, 'host-recording')
  await snap(guest, 'guest-recording')
  await button(host, 'Side by side').click()
  const picture = () => host.getByLabel('Your camera').evaluate((v: HTMLVideoElement) => v.videoWidth > 0 && !v.paused)
  await expect.poll(picture).toBe(true)
  await snap(host, 'host-recording-side')
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')

  await record(host, guest)
  await host.waitForTimeout(6 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await end(host, guest)
  await snap(host, 'host-done')
  await snap(guest, 'guest-done')

  const takes = await fetchTakes(sessionId, 2)
  expect(takes.map((t) => t.manifest.status)).toEqual(['complete', 'complete'])
  for (const { report } of takes) expect(report.match(/missing: none/g)).toHaveLength(4)
  const [first] = takes
  for (const person of ['George', 'Sam']) {
    const durations = convert(first!.tracks(person, 'cam')[0]!.file, first!.tracks(person, 'mic')[0]!.file)
    console.log(person, durations, first!.tracks(person, 'mic')[0]!.clock)
    for (const seconds of durations) expect(seconds).toBeGreaterThan(13)
  }
  const times = ['George', 'Sam'].map((person) => beepTime(first!.tracks(person, 'mic')[0]!))
  console.log('beep apart by', times[0]! - times[1]!, 'ms')
  expect(Math.abs(times[0]! - times[1]!)).toBeLessThan(50)

  await host.goto(`${URL}/host`)
  await expect(host.locator('.sessions li').filter({ has: host.locator(`a[href$="${sessionId}"]`) })).toContainText('Complete')
  await snap(host, 'host-sessions')
})

test('a guest whose tab crashes is back in the take by themselves', async () => {
  const { host, guest, guestBrowser, sessionId, link } = await startCall()
  await record(host, guest)
  await host.waitForTimeout(10 * SECONDS)
  const crashed = guest.waitForEvent('crash')
  const cdp = await guestBrowser.newCDPSession(guest)
  void cdp.send('Page.crash').catch(() => {})
  await crashed
  await guest.close()
  await expect(host.locator('.people')).toContainText('Lost contact')

  const again = await openPage(guestBrowser, link)
  await heading(again, 'Recording')
  await host.waitForTimeout(8 * SECONDS)
  await button(host, 'Stop').click()
  await heading(again, 'You’re in, not recording yet')
  await end(host, again)
  const [take] = await fetchTakes(sessionId)
  expect(take!.manifest.status).toBe('complete')
  for (const kind of ['cam', 'mic'] as const) {
    expect(take!.tracks('Sam', kind).map((t) => t.interrupted)).toEqual([true, false])
    expect(take!.tracks('George', kind).map((t) => t.interrupted)).toEqual([false])
  }
  expect(take!.report.match(/missing: none/g)).toHaveLength(6)
})

test('Stop reaches a guest who was offline, and nothing is lost', async () => {
  const { host, guest, guestBrowser, sessionId } = await startCall()
  await record(host, guest)
  await host.waitForTimeout(6 * SECONDS)
  await guestBrowser.setOffline(true)
  await host.waitForTimeout(10 * SECONDS)
  await button(host, 'Stop').click()
  await host.waitForTimeout(10 * SECONDS)
  await guestBrowser.setOffline(false)
  await heading(guest, 'You’re in, not recording yet')
  await end(host, guest)
  const [take] = await fetchTakes(sessionId)
  expect(take!.manifest.status).toBe('complete')
  expect(take!.report.match(/missing: none/g)).toHaveLength(4)
})

test('a second browser takes over from the first', async () => {
  const { host, guest, sessionId, link } = await startCall()
  await record(host, guest)
  await host.waitForTimeout(6 * SECONDS)
  const second = await openPage(await openBrowser('second'), link)
  await agree(second)
  await heading(guest, 'You joined in another window')
  await button(second, 'Join George').click()
  await heading(second, 'Recording')
  await host.waitForTimeout(6 * SECONDS)
  await button(host, 'Stop').click()
  await heading(second, 'You’re in, not recording yet')
  await end(host, second)
  const [take] = await fetchTakes(sessionId)
  expect(take!.manifest.status).toBe('complete')
  expect(take!.tracks('Sam', 'cam')).toHaveLength(2)
  expect(take!.report.match(/missing: none/g)).toHaveLength(6)
})

test('the take goes on while the host reloads', async () => {
  const { host, guest, sessionId } = await startCall()
  await record(host, guest)
  await host.waitForTimeout(6 * SECONDS)
  host.on('dialog', (dialog) => void dialog.accept())
  await host.reload()
  await heading(host, 'Recording')
  await heading(guest, 'Recording')
  await host.waitForTimeout(6 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await end(host, guest)
  const [take] = await fetchTakes(sessionId)
  expect(take!.manifest.status).toBe('complete')
  expect([take!.tracks('George', 'mic').length, take!.tracks('Sam', 'mic').length]).toEqual([2, 1])
})

test('a slow upload keeps the guest on the yellow page until all of it is in', async () => {
  const { host, guest, sessionId } = await startCall()
  await record(host, guest)
  await guest.route('**/chunks/**', (route) => route.abort())
  await host.waitForTimeout(9 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await button(host, 'End the call').click()
  await heading(guest, 'Keep this open')
  await heading(host, 'Waiting for Sam')
  await expect(guest.getByText(/^0% sent$/)).toBeVisible()
  await snap(guest, 'guest-uploading')
  await snap(host, 'host-waiting')
  await guest.unroute('**/chunks/**')
  await heading(guest, /All done/)
  await heading(host, 'Everything is here')
  const [take] = await fetchTakes(sessionId)
  expect(take!.manifest.status).toBe('complete')
})

test('opening the call again leaves the guest’s camera off until they click', async () => {
  const { host, guest, sessionId } = await startCall()
  await record(host, guest)
  await host.waitForTimeout(5 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await end(host, guest)
  await button(host, 'Record another take').click()
  await heading(guest, 'George opened the call again')
  expect(await guest.evaluate(() => (window as unknown as TestWindow).testStream.getTracks().map((t) => t.readyState))).toEqual(['ended', 'ended'])
  await snap(guest, 'guest-again')
  await button(guest, 'Turn on camera and mic').click()
  await button(guest, 'Join George').click()
  await button(host, 'Join').click()
  await expect(host.locator('.people li').filter({ hasText: 'Sam' })).toContainText('Ready')
  await record(host, guest)
  await host.waitForTimeout(5 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await end(host, guest)
  expect((await fetchTakes(sessionId, 2)).map((t) => t.manifest.status)).toEqual(['complete', 'complete'])
})

test('a camera that dies is back in the next take', async () => {
  const { host, guest, sessionId } = await startCall()
  const unplug = () => guest.evaluate(() => {
    const [video] = (window as unknown as TestWindow).testStream.getVideoTracks()
    video!.stop()
    video!.dispatchEvent(new Event('ended'))
  })
  await record(host, guest)
  await host.waitForTimeout(5 * SECONDS)
  await unplug()
  await expect(host.locator('.people')).toContainText('A camera or microphone stopped')
  await host.waitForTimeout(3 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await record(host, guest)
  await host.waitForTimeout(5 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await button(host, 'End the call').click()
  await heading(guest, /All done/)
  const [first, second] = await fetchTakes(sessionId, 2)
  expect([first!.manifest.status, second!.manifest.status]).toEqual(['partial', 'complete'])
  expect(probe('stream=codec_type', second!.tracks('Sam', 'cam')[0]!.file).split('\n').sort()).toEqual(['audio', 'video'])
})
