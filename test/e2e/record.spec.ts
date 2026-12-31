import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { type BrowserContext, chromium, expect, type Page, test } from '@playwright/test'
import type { ChunkMeta, TrackRecord } from '../../src/recorder/types.ts'

const URL = process.env.E2E_URL ?? 'http://localhost:8799'
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token'
const SECONDS = 1000

let context: BrowserContext
let folder: string

test.beforeEach(async ({}, info) => {
  mkdirSync(info.outputDir, { recursive: true })
  folder = mkdtempSync(info.outputPath('run-'))
  context = await chromium.launchPersistentContext(join(folder, 'profile'), {
    channel: 'chrome',
    args: [
      '--use-fake-device-for-media-stream=fps=30',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  })
  await context.addInitScript((token) => {
    localStorage.setItem('token', token)
    // On a Mac, even Chrome's fake microphone waits for system permission, so a tone stands in for it.
    const devices = navigator.mediaDevices
    const original = devices.getUserMedia.bind(devices)
    devices.getUserMedia = async (constraints) => {
      const stream = await original({ video: constraints?.video })
      const audio = new AudioContext({ sampleRate: 48_000 })
      const tone = audio.createOscillator()
      const output = audio.createMediaStreamDestination()
      tone.connect(output)
      tone.start()
      Object.assign(window, { testStream: stream })
      stream.addTrack(output.stream.getAudioTracks()[0]!)
      return stream
    }
    const locks: WakeLockSentinel[] = []
    Object.assign(window, { testLocks: locks })
    const request = navigator.wakeLock.request.bind(navigator.wakeLock)
    navigator.wakeLock.request = async (type) => {
      const lock = await request(type)
      locks.push(lock)
      return lock
    }
  }, TOKEN)
})
test.afterEach(() => context.close())

async function openPage(): Promise<Page> {
  const page = await context.newPage()
  page.on('pageerror', (error) => console.error(error))
  await page.goto(URL)
  await expect(page.locator('#state')).toHaveText('Ready')
  return page
}

async function record(page: Page): Promise<string> {
  await page.click('#record')
  await expect(page.locator('#state')).toHaveText('Recording')
  return page.locator('#take').innerText()
}

async function stop(page: Page, take: string) {
  await page.click('#stop')
  await expect(page.locator('#log')).toContainText(`Take ${take} is uploaded`, { timeout: 60_000 })
}

type Track = TrackRecord & { chunks: ChunkMeta[] }

function fetchTake(take: string) {
  const out = join(folder, 'take')
  const args = ['tools/fetch-take.mjs', '--url', URL, '--session', 'step1', '--take', take, '--out', out]
  const report = execFileSync('node', args, { env: { ...process.env, DOUBLE_ENDER_TOKEN: TOKEN }, encoding: 'utf8' })
  const { tracks } = JSON.parse(readFileSync(join(out, 'take.json'), 'utf8')) as { tracks: Track[] }
  const get = (kind: 'cam' | 'mic') => ({
    track: tracks.find((t) => t.kind === kind)!,
    file: join(out, readdirSync(out).find((name) => name.includes(`_${kind}_`))!),
  })
  return { report, cam: get('cam'), mic: get('mic') }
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

test('a 30-second take arrives complete and converts', async () => {
  const page = await openPage()
  const take = await record(page)
  await page.waitForTimeout(30 * SECONDS)
  await stop(page, take)
  const { report, cam, mic } = fetchTake(take)
  console.log(report, 'type:', cam.track.mimeType, '|', mic.track.mimeType, JSON.stringify(cam.track.settings))
  expect(report.match(/missing: none/g)).toHaveLength(2)
  expect(probe('stream=codec_name', cam.file).split('\n').sort()).toEqual([expect.stringMatching(/aac|opus/), 'h264'])
  expect(probe('stream=codec_name', mic.file)).toBe('opus')
  const durations = convert(cam.file, mic.file)
  console.log({ durations })
  for (const seconds of durations) {
    expect(seconds).toBeGreaterThan(28)
    expect(seconds).toBeLessThan(32)
  }
})

test('after a crash, everything on disk uploads', async () => {
  const page = await openPage()
  const take = await record(page)
  await page.waitForTimeout(15 * SECONDS)
  const crashed = page.waitForEvent('crash')
  const cdp = await context.newCDPSession(page)
  void cdp.send('Page.crash').catch(() => {})
  await crashed
  await page.close()

  const again = await openPage()
  await expect(again.locator('#log')).toContainText(`Take ${take} is uploaded`, { timeout: 60_000 })
  const { report, cam, mic } = fetchTake(take)
  expect(report.match(/interrupted, missing: none/g)).toHaveLength(2)
  const durations = convert(cam.file, mic.file)
  console.log(report, { durations })
  // 15 seconds, less the slice that was still being filled.
  expect(durations[1]).toBeGreaterThan(10.5)
})

test('20 seconds offline loses nothing', async () => {
  const page = await openPage()
  const take = await record(page)
  await page.waitForTimeout(6 * SECONDS)
  await context.setOffline(true)
  await page.waitForTimeout(20 * SECONDS)
  expect(Number(await page.locator('#pending').innerText())).toBeGreaterThan(4)
  await context.setOffline(false)
  await page.waitForTimeout(4 * SECONDS)
  await stop(page, take)
  expect(fetchTake(take).report.match(/stopped, missing: none/g)).toHaveLength(2)
})

test('an unplugged camera shows on the page, and the wake lock comes back after it is dropped', async () => {
  const page = await openPage()
  const take = await record(page)
  const locks = () => page.evaluate(() => (window as unknown as { testLocks: WakeLockSentinel[] }).testLocks.map((l) => l.released))
  await expect.poll(locks).toEqual([false])
  await page.evaluate(() => (window as unknown as { testLocks: WakeLockSentinel[] }).testLocks[0]!.release())
  await expect.poll(locks).toEqual([true, false])

  await page.waitForTimeout(5 * SECONDS)
  await page.evaluate(() => {
    const { testStream } = window as unknown as { testStream: MediaStream }
    testStream.getVideoTracks()[0]!.dispatchEvent(new Event('ended'))
  })
  await expect(page.locator('#state')).toContainText('NOT RECORDING PROPERLY')
  await page.waitForTimeout(5 * SECONDS)
  await stop(page, take)
  const { cam, mic } = fetchTake(take)
  expect([cam.track.ended, mic.track.ended]).toEqual(['interrupted', 'stopped'])
  expect(mic.track.lastSeq).toBeGreaterThan(cam.track.lastSeq)
  await expect.poll(locks).toEqual([true, true])
})
