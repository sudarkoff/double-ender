import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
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

/** Waits for the take's manifest to reach `revision`, then downloads it with the real tool. */
async function fetchTake(take: string, revision = 1) {
  const out = join(folder, `take-${revision}`)
  for (let attempt = 1; ; attempt++) {
    const bucket = await openBucket()
    try {
      const line = (await tool([], bucket.env)).split('\n').find((l) => l.includes(take))
      if (line && Number(/revision (\d+)/.exec(line)?.[1]) >= revision) {
        const report = await tool([line.split(' ')[0]!, '--out', out], bucket.env)
        const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as ReturnType<typeof buildManifest>
        const get = (kind: 'cam' | 'mic') => ({
          track: manifest.tracks.find((t) => t.kind === kind)!,
          file: join(out, readdirSync(out).find((name) => name.includes(`_${kind}_1`))!),
        })
        return { report, manifest, cam: get('cam'), mic: get('mic') }
      }
    } finally {
      bucket.close()
    }
    if (attempt === 15) throw new Error(`No manifest with revision ${revision} for ${take}`)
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

test('a 30-second take arrives complete and converts', async () => {
  // Left over from a session that is gone. It must not hold up this one.
  await context.addInitScript(() => localStorage.setItem('running', JSON.stringify(['s_gone/takes/t_gone'])))
  const page = await openPage()
  const take = await record(page)
  await page.waitForTimeout(30 * SECONDS)
  await stop(page, take)
  const { report, cam, mic } = await fetchTake(take)
  console.log(report, cam.track.mimeType, '|', mic.track.mimeType)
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
  const { report, cam, mic } = await fetchTake(take)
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
  const { manifest, report } = await fetchTake(take)
  expect(manifest.status).toBe('complete')
  expect(report.match(/missing: none/g)).toHaveLength(2)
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
  const { manifest, cam, mic } = await fetchTake(take)
  expect(manifest.status).toBe('partial')
  expect([cam.track.interrupted, mic.track.interrupted]).toEqual([true, false])
  expect(mic.track.chunks.length).toBeGreaterThan(cam.track.chunks.length)
  await expect.poll(locks).toEqual([true, true])
})

test('Finish while offline is partial, and going online completes it', async () => {
  const page = await openPage()
  const take = await record(page)
  await page.waitForTimeout(6 * SECONDS)
  // Only this browser's uploads fail, so the host can still press Stop and Finish.
  await page.route('**/api/s/**', (route) => route.abort())
  await page.waitForTimeout(9 * SECONDS)
  await page.click('#stop')
  await expect(page.locator('#state')).toHaveText('Stopped')
  await page.waitForTimeout(1 * SECONDS)
  await page.click('#finish')
  const early = await fetchTake(take)
  expect(early.manifest).toMatchObject({ status: 'partial', revision: 1 })
  await page.unroute('**/api/s/**')
  await expect(page.locator('#log')).toContainText(`Take ${take} is uploaded`, { timeout: 60_000 })
  const late = await fetchTake(take, 2)
  expect(late.manifest.status).toBe('complete')
  expect(late.cam.track.chunks.length).toBeGreaterThan(early.cam.track.chunks.length)
})
