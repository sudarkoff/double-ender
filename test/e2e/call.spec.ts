import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { type BrowserContext, expect, type Page } from '@playwright/test'
import { button, end, fetchTakes, heading, joinAsGuest, joinAsHost, newSession, probe, record, SECONDS, snap, startCall, test, type TestWindow } from './helpers.ts'

test.skip(!process.env.CALL_ENV, 'Real calls need CALL_ENV, see playwright.config.ts')

/** The players are not in the page, so this keeps track of them. */
async function watchSound(browser: BrowserContext): Promise<void> {
  await browser.addInitScript(() => {
    const players = new Set<HTMLMediaElement>()
    Object.assign(window, { players })
    const { play } = HTMLMediaElement.prototype
    HTMLMediaElement.prototype.play = function () {
      if (this instanceof HTMLAudioElement) players.add(this)
      return play.call(this)
    }
  })
}

/** How many other people are heard: players that play, and whose sound is not silence. */
const heard = (page: Page) => page.evaluate(async () => {
  const players = [...(window as unknown as { players: Set<HTMLMediaElement> }).players].filter((p) => p.srcObject && !p.paused && !p.muted)
  const audio = new AudioContext()
  const loud = await Promise.all(players.map(async (player) => {
    const analyser = new AnalyserNode(audio)
    audio.createMediaStreamSource(player.srcObject as MediaStream).connect(analyser)
    await new Promise((r) => setTimeout(r, 300))
    const samples = new Float32Array(analyser.fftSize)
    analyser.getFloatTimeDomainData(samples)
    return samples.some((s) => Math.abs(s) > 0.005)
  }))
  await audio.close()
  return loud.filter(Boolean).length
})

/** The names of the other people whose pictures move. */
const seen = (page: Page) => page.evaluate(async () => {
  const videos = [...document.querySelectorAll<HTMLVideoElement>('.tile video:not(.mirror)')]
  const frames = () => videos.map((v) => v.getVideoPlaybackQuality().totalVideoFrames)
  const before = frames()
  await new Promise((r) => setTimeout(r, 500))
  const after = frames()
  return videos.filter((_, i) => after[i]! > before[i]! + 5).map((v) => v.getAttribute('aria-label')).sort()
})

async function expectCall(page: Page, ...names: string[]): Promise<void> {
  await expect.poll(() => seen(page), { timeout: 45_000 }).toEqual(names)
  await expect.poll(() => heard(page), { timeout: 15_000 }).toBe(names.length)
}

test('two people see and hear each other, and it leaves the recording as it was', async () => {
  const { host, guest, sessionId } = await startCall(watchSound)
  await expectCall(host, 'Sam')
  await expectCall(guest, 'George')
  await snap(host, 'call-host-ready')
  await record(host, guest)
  // Nothing else may happen now, because even a screenshot costs a frame or two.
  await host.waitForTimeout(15 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await end(host, guest)
  const [take] = await fetchTakes(sessionId)
  expect(take!.report.match(/missing: none/g)).toHaveLength(4)
  for (const person of ['George', 'Sam']) {
    const { file } = take!.tracks(person, 'cam')[0]!
    expect(probe('stream=codec_name,width,height,channels', file).split(/\s+/).sort()).toEqual([expect.stringMatching(/,2$/), 'h264,1920,1080'])
    const times = probe('packet=codec_type,pts_time', file).split('\n').filter((l) => l.startsWith('video,')).map((l) => Number(l.split(',')[1])).sort((a, b) => a - b)
    const longest = Math.max(...times.slice(1).map((t, i) => t - times[i]!))
    console.log(person, times.length, 'frames, longest gap', longest)
    expect(times.length / (times.at(-1)! - times[0]!)).toBeGreaterThan(29)
    // Both ends share this computer, which costs a few frames. Two computers are the real test.
    expect(longest).toBeLessThan(0.3)
  }
})

test('a guest who reloads is there once, and comes back by themselves', async () => {
  const { host, guest } = await startCall(watchSound)
  await expectCall(host, 'Sam')
  await record(host, guest)
  await guest.reload()
  await heading(guest, 'Recording')
  await expectCall(guest, 'George')
  await expectCall(host, 'Sam')
  await snap(host, 'call-host-recording')
  await snap(guest, 'call-guest-recording')
})

test('three guests all see and hear each other', async () => {
  const { host, hostBrowser, links } = await newSession('Ann', 'Bo', 'Cy')
  await watchSound(hostBrowser)
  await host.reload()
  await joinAsHost(host)
  const guests = []
  for (const [i, link] of links.entries()) guests.push((await joinAsGuest(`guest-${i}`, link, watchSound)).guest)
  await expectCall(host, 'Ann', 'Bo', 'Cy')
  const names = ['Ann', 'Bo', 'Cy', 'George']
  const views = await Promise.all(guests.map(async (guest) => {
    await expect.poll(async () => (await seen(guest)).length, { timeout: 45_000 }).toBe(3)
    await expect.poll(() => heard(guest)).toBe(3)
    return seen(guest)
  }))
  // The links come in any order, and the one name that guests don't see is their own.
  const own = views.map((view) => names.find((n) => !view.includes(n))!)
  expect([...own].sort()).toEqual(['Ann', 'Bo', 'Cy'])
  // Nobody's picture covers another's.
  for (const page of [host, guests[0]!]) {
    const boxes = await page.locator('.tile').evaluateAll((tiles) => tiles.map((t) => t.getBoundingClientRect().toJSON() as DOMRect))
    expect(boxes).toHaveLength(4)
    expect(boxes.filter((a, i) => boxes.some((b, j) => i < j && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom))).toEqual([])
  }
  await snap(host, 'call-host-three')
  await snap(guests[0]!, 'call-guest-three')
  await button(host, 'Record').click()
  await heading(host, 'Recording')
  // The switch only makes sense with one guest.
  await expect(button(host, 'Side by side')).toBeHidden()
  await expect(host.locator('.tile')).toHaveCount(4)
  await button(guests[0]!, 'Full screen').waitFor()
  await expect(button(guests[0]!, 'Speaker')).toHaveCount(0)

  // Each picture would go black for a moment if it were made again.
  await host.evaluate(() => document.querySelectorAll('.tile').forEach((tile) => tile.setAttribute('data-first', '')))
  const large = host.locator('.tile.large .who')
  const talk = (page: Page, seconds: number) => page.evaluate((seconds) => {
    for (let at = 0; at < seconds * 1000; at += 200) (window as unknown as TestWindow).beepAt(Date.now() + 200 + at)
  }, seconds)
  await button(host, 'Speaker').click()
  await expect(large).toHaveCount(1)
  for (const i of [1, 2, 0]) {
    await talk(guests[i]!, 4)
    await expect(large).toHaveText(own[i]!)
    await host.waitForTimeout(3 * SECONDS)
  }
  // A short sound changes nothing, and neither does the host, who never is the large one.
  await talk(guests[1]!, 0.6)
  await talk(host, 3)
  await host.waitForTimeout(4 * SECONDS)
  await expect(large).toHaveText(own[0]!)
  for (const [name, width, height] of [['wide', 1500, 620], ['window', 1280, 800], ['narrow', 600, 900]] as const) {
    await host.setViewportSize({ width, height })
    await expect.poll(() => host.evaluate(() => {
      const boxes = [...document.querySelectorAll('.tile')].map((t) => ({ isLarge: t.classList.contains('large'), ...t.getBoundingClientRect().toJSON() }))
      const top = boxes.find((b) => b.isLarge)!
      const row = boxes.filter((b) => !b.isLarge)
      return {
        below: row.every((b) => b.top >= top.bottom), oneRow: new Set(row.map((b) => Math.round(b.top))).size,
        fits: boxes.every((b) => b.left >= 0 && b.right <= innerWidth) && document.documentElement.scrollHeight <= innerHeight,
        isLarger: row.every((b) => b.height * 2 < top.height),
      }
    }), name).toEqual({ below: true, oneRow: 1, fits: true, isLarger: true })
    await snap(host, `speaker-${name}`)
  }
  await host.setViewportSize({ width: 1280, height: 800 })
  await expect(host.locator('.tile[data-first]')).toHaveCount(4)
  await button(host, 'Grid').click()
  await expect(large).toHaveCount(0)
  await button(host, 'Speaker').click()
  await expect(large).toHaveCount(1)
  await guests[1]!.close()
  await guests[2]!.close()
  await expect(button(host, 'Side by side')).toBeVisible({ timeout: 45_000 })
  await button(host, 'Stop').click()
})

test('the call comes back by itself after 20 seconds without a network', async () => {
  const { host, guest, guestBrowser } = await startCall(watchSound)
  await expectCall(guest, 'George')
  await guestBrowser.setOffline(true)
  await guest.waitForTimeout(20 * SECONDS)
  await guestBrowser.setOffline(false)
  await expectCall(guest, 'George')
  await expectCall(host, 'Sam')
})

/** The real bucket of the backups, also when the Worker runs on this computer. */
function backups() {
  const env = parseEnv(readFileSync(process.env.CALL_ENV!, 'utf8'))
  const request = (path: string, ...args: string[]) => execFileSync('curl', [
    '--silent', '--show-error', '--fail', '--aws-sigv4', 'aws:amz:auto:s3', '--header', 'x-amz-content-sha256: UNSIGNED-PAYLOAD', '--config', '-', ...args,
    `https://${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com/double-ender-backups${path}`,
  ], { encoding: 'utf8', input: `user = "${env.BACKUP_ACCESS_KEY_ID}:${env.BACKUP_SECRET_ACCESS_KEY}"` })
  return {
    list: (prefix: string) => [...request(`?list-type=2&prefix=${encodeURIComponent(prefix)}`).matchAll(/<Key>(.*?)<\/Key>/g)].map((m) => m[1]!),
    download: (key: string, file: string) => request(`/${key}`, '--output', file),
    remove: (key: string) => request(`/${key}`, '--request', 'DELETE'),
  }
}

test('each take has a backup of the call in the bucket, also when they follow each other closely', async ({}, info) => {
  const { host, guest, sessionId } = await startCall(watchSound)
  await expectCall(host, 'Sam')
  await record(host, guest)
  await host.waitForTimeout(20 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await record(host, guest)
  await host.waitForTimeout(20 * SECONDS)
  await expect(host.getByText('The backup of the call isn’t running')).toHaveCount(0)
  await button(host, 'Stop').click()
  await end(host, guest)
  const bucket = backups()
  const videos = () => bucket.list(`call/${sessionId}/`).filter((key) => key.endsWith('.mp4'))
  await expect.poll(videos, { timeout: 100_000, intervals: [3000] }).toHaveLength(2)
  console.log(bucket.list(`call/${sessionId}/`))
  for (const [i, key] of videos().entries()) {
    const file = info.outputPath(`backup-${i}.mp4`)
    bucket.download(key, file)
    const [streams, seconds] = [probe('stream=codec_type,width,height', file), Number(probe('format=duration', file))]
    console.log(streams.split(/\s+/), seconds)
    expect(streams).toContain('video')
    expect(streams).toContain('audio')
    expect(seconds).toBeGreaterThan(8)
  }
  for (const key of bucket.list(`call/${sessionId}/`)) bucket.remove(key)
})

test('the guest hears a moment that the host plays for everyone, and the next take doesn’t', async () => {
  const { host, guest, sessionId } = await startCall(watchSound)
  await expectCall(guest, 'George')
  /** The loudest that the guest hears within a second and a half. */
  const loudest = () => guest.evaluate(async () => {
    const audio = new AudioContext()
    const analyser = new AnalyserNode(audio, { fftSize: 8192 })
    for (const player of (window as unknown as { players: Set<HTMLMediaElement> }).players)
      if (player.srcObject && !player.paused) audio.createMediaStreamSource(player.srcObject as MediaStream).connect(analyser)
    const samples = new Float32Array(analyser.fftSize)
    let most = 0
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 100))
      analyser.getFloatTimeDomainData(samples)
      most = samples.reduce((m, s) => Math.max(m, Math.abs(s)), most)
    }
    await audio.close()
    return most
  })
  await record(host, guest)
  await host.waitForTimeout(2 * SECONDS)
  await host.evaluate(() => (window as unknown as TestWindow).distort(6))
  await host.waitForTimeout(12 * SECONDS)
  await button(host, 'Stop').click()
  await expect(host.locator('.band')).toContainText('Your recorded sound is distorted')
  await expect(host.locator('.band')).not.toContainText('Checking')
  expect(await loudest()).toBeLessThan(0.3)
  const play = host.locator('.band').getByRole('button', { name: 'Play for everyone' })
  await expect(async () => {
    if (await play.isVisible()) await play.click()
    else await host.locator('.band').getByRole('button', { name: /Try again/ }).click({ timeout: 500 })
    await expect(host.locator('.band').getByRole('button', { name: 'Stop' })).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 30_000 })
  await expect.poll(loudest, { timeout: 15_000 }).toBeGreaterThan(0.5)
  // Record cuts it off. The microphone comes back, and nobody records the clip.
  await record(host, guest)
  await expect.poll(loudest, { timeout: 15_000 }).toBeLessThan(0.3)
  await expectCall(guest, 'George')
  await host.waitForTimeout(6 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await end(host, guest)
  const [, second] = await fetchTakes(sessionId, 2)
  for (const person of ['George', 'Sam']) {
    const { stderr } = spawnSync('ffmpeg', ['-hide_banner', '-i', second!.tracks(person, 'mic')[0]!.file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' })
    expect(Number(/max_volume: (\S+) dB/.exec(stderr)![1])).toBeLessThan(-15)
  }
})

test('a guest’s computer that can’t keep up sends a smaller picture, and the host is told', async () => {
  const { host, guest, sessionId } = await startCall(async (browser) => {
    await watchSound(browser)
    await browser.addInitScript(() => {
      if (!location.pathname.startsWith('/guest')) return
      const pace = Object.assign(window, { framesPerSecond: 30, checkMs: 0 })
      const decode = OfflineAudioContext.prototype.decodeAudioData
      OfflineAudioContext.prototype.decodeAudioData = async function (...args) {
        await new Promise((r) => setTimeout(r, pace.checkMs))
        return decode.apply(this, args)
      }
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await original(constraints)
        const canvas = Object.assign(document.createElement('canvas'), { width: 1920, height: 1080 })
        const context = canvas.getContext('2d')!
        const draw = () => {
          context.fillStyle = `hsl(${(performance.now() / 20) % 360} 60% 50%)`
          context.fillRect(0, 0, 1920, 1080)
          setTimeout(draw, 1000 / pace.framesPerSecond)
        }
        draw()
        return new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...stream.getAudioTracks()])
      }
    })
  })
  await expectCall(host, 'Sam')
  const width = () => host.locator('.tile', { hasText: 'Sam' }).locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth)
  await expect.poll(width, { timeout: 30_000 }).toBe(640)
  await record(host, guest)
  await host.waitForTimeout(9 * SECONDS)
  expect(await width()).toBe(640)
  await guest.evaluate(() => Object.assign(window, { framesPerSecond: 12, checkMs: 9000 }))
  await expect.poll(width, { timeout: 30_000 }).toBe(320)
  const warning = host.getByText('Sam’s computer is struggling. Ask them to close other apps or plug in the charger.')
  await expect(warning).toBeVisible({ timeout: 50_000 })
  await expect(host.getByText('Everyone is being saved')).toBeVisible()
  await expect(guest.getByText(/struggling/)).toHaveCount(0)
  await snap(host, 'host-struggling')
  await guest.evaluate(() => Object.assign(window, { framesPerSecond: 30, checkMs: 0 }))
  await expect(warning).toBeHidden({ timeout: 30_000 })
  await button(host, 'Stop').click()
  await expect(host.locator('.band')).toContainText('You have everything', { timeout: 30_000 })
  // The next take starts with the usual picture.
  await expect.poll(width, { timeout: 15_000 }).toBe(640)
  await end(host, guest)
  const [take] = await fetchTakes(sessionId)
  expect(probe('stream=codec_name,width', take!.tracks('Sam', 'cam')[0]!.file)).toContain('1920')
})
