import { expect, type Page } from '@playwright/test'
import { button, end, heading, record, SECONDS, snap, startCall, test, type TestWindow } from './helpers.ts'

const distort = (page: Page, seconds: number) => page.evaluate((s) => (window as unknown as TestWindow).distort(s), seconds)

test('a guest’s distorted microphone: the host is warned, hears it after Stop, and lets it pass', async () => {
  const { host, guest } = await startCall()
  await record(host, guest)
  await host.waitForTimeout(6 * SECONDS)
  await distort(guest, 6)
  await expect(host.getByText('Sam’s microphone is distorting. Ask them to move back a little.')).toBeVisible({ timeout: 15_000 })
  await snap(host, 'host-warning')
  await expect(guest.getByText(/distort/)).toHaveCount(0)
  await button(host, 'Got it').click()
  await expect(host.getByText(/is distorting/)).toBeHidden()
  await expect(host.getByText('1 moment to check after Stop')).toBeVisible()
  await button(host, 'Stop').click()

  const band = host.locator('.band')
  await expect(band).toContainText('Stay on the call')
  await expect(band).toContainText(/Sam’s recorded sound is distorted for \d seconds/)
  await snap(host, 'host-band-bad')
  await expect(guest.locator('.band')).toHaveCount(0)
  // Everything of it may take a moment to arrive.
  await expect(async () => {
    if (await band.getByRole('button', { name: /^Play$|Try again/ }).isVisible()) await band.getByRole('button', { name: /^Play$|Try again/ }).click()
    await expect(button(host, 'Stop')).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 30_000 })
  await expect(band.getByRole('button', { name: 'Play' })).toBeVisible({ timeout: 15_000 })
  await button(host, 'It’s fine').click()
  await expect(band).toContainText('You have everything')
  await expect(band).toContainText('You can say goodbye.')
  await expect(button(host, 'End the call')).toHaveCount(1)
  await snap(host, 'host-band-good')
  await end(host, guest)
})

test('a recorder that saves silence is noticed while the microphone works', async () => {
  const { host, guest } = await startCall(async (browser) => {
    await browser.addInitScript(() => {
      if (!location.pathname.startsWith('/guest')) return
      const Real = MediaRecorder
      window.MediaRecorder = new Proxy(Real, {
        construct(target, [stream, options]: [MediaStream, MediaRecorderOptions]) {
          if (stream.getVideoTracks().length > 0) return new target(stream, options)
          const audio = new AudioContext()
          const nothing = new ConstantSourceNode(audio, { offset: 0 })
          const output = audio.createMediaStreamDestination()
          nothing.connect(output)
          nothing.start()
          return new target(output.stream, options)
        },
      })
    })
  })
  await record(host, guest)
  await expect(host.getByText('Sam’s sound isn’t being saved, though the microphone works. Stop and record a new take.')).toBeVisible({ timeout: 20_000 })
  await button(host, 'Stop').click()
  await expect(host.locator('.band')).toContainText('Sam’s recorded sound is silent')
  await expect(host.locator('.band').getByRole('button', { name: 'Play' })).toHaveCount(0)
})

test('good sound gets no warning, and a reload in the take doesn’t leave the band waiting', async () => {
  const { host, guest } = await startCall()
  await record(host, guest)
  await host.waitForTimeout(6 * SECONDS)
  await guest.reload()
  await heading(guest, 'Recording')
  await host.waitForTimeout(6 * SECONDS)
  await expect(button(host, 'Got it')).toBeHidden()
  await expect(host.getByText(/to check after Stop/)).toHaveCount(0)
  await button(host, 'Stop').click()
  await expect(host.locator('.band')).toContainText('You have everything', { timeout: 20_000 })
})

test('a guest’s camera dies in the take: the host is never told that they can go', async () => {
  const { host, guest } = await startCall()
  // A slow line, so that the uploads still go on after Stop.
  await guest.route('**/chunks/**', async (route) => {
    await new Promise((r) => setTimeout(r, 2000))
    await route.continue().catch(() => {})
  })
  await record(host, guest)
  await host.waitForTimeout(6 * SECONDS)
  await guest.evaluate(() => {
    const [camera] = (window as unknown as { testStream: MediaStream }).testStream.getVideoTracks()
    camera!.stop()
    camera!.dispatchEvent(new Event('ended'))
  })
  await host.waitForTimeout(3 * SECONDS)
  const said: string[] = []
  await host.exposeFunction('heard', (text: string) => said.push(text))
  await host.evaluate(() => {
    const tell = () => void (window as unknown as { heard(text: string): void }).heard(document.querySelector<HTMLElement>('.band:not([hidden])')?.textContent ?? '')
    new MutationObserver(tell).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true })
  })
  await button(host, 'Stop').click()
  await expect(host.locator('.band')).toContainText('Stay on the call')
  await host.waitForTimeout(12 * SECONDS)
  await expect(host.locator('.band')).toContainText('Stay on the call')
  expect(said.filter((text) => /goodbye|everything/.test(text))).toEqual([])
})

test('a guest’s camera goes black, and later out of focus: the host hears about the first at once and about both after Stop', async () => {
  const { host, guest } = await startCall(async (browser) => {
    await browser.addInitScript(() => {
      if (!location.pathname.startsWith('/guest')) return
      const view = Object.assign(window, { view: 'normal' })
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await original(constraints)
        const canvas = Object.assign(document.createElement('canvas'), { width: 1920, height: 1080 })
        const context = canvas.getContext('2d')!
        const scene = new OffscreenCanvas(1920, 1080)
        const pen = scene.getContext('2d')!
        for (let i = 0; i < 9000; i++) {
          pen.fillStyle = `hsl(${(i * 47) % 360} 40% ${30 + ((i * 31) % 50)}%)`
          pen.fillRect((i * 7919) % 1920, (i * 104_729) % 1080, 30, 20)
        }
        const soft = new OffscreenCanvas(1920, 1080)
        Object.assign(soft.getContext('2d')!, { filter: 'blur(8px)' }).drawImage(scene, 0, 0)
        setInterval(() => {
          const x = (performance.now() / 20) % 200
          context.fillRect(0, 0, 1920, 1080)
          if (view.view !== 'black') context.drawImage(view.view === 'soft' ? soft : scene, -x, 0, 2120, 1080)
        }, 1000 / 30)
        return new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...stream.getAudioTracks()])
      }
    })
  })
  const show = (view: string) => guest.evaluate((v) => Object.assign(window, { view: v }), view)
  await record(host, guest)
  await host.waitForTimeout(36 * SECONDS)
  await expect(host.getByText(/to check after Stop/)).toHaveCount(0)
  await show('black')
  const warning = host.getByText('Sam’s picture is black. Ask them to check their camera.')
  await expect(warning).toBeVisible({ timeout: 25_000 })
  await snap(host, 'host-black')
  await show('normal')
  await expect(warning).toBeHidden({ timeout: 15_000 })
  await show('soft')
  await expect(host.getByText('2 moments to check after Stop')).toBeVisible({ timeout: 45_000 })
  // It is no reason to interrupt anyone.
  await expect(host.getByText(/focus/)).toHaveCount(0)
  await button(host, 'Stop').click()
  const band = host.locator('.band')
  await expect(band).toContainText(/Sam’s recorded picture is black for \d+ seconds/)
  await expect(band).toContainText(/Sam’s recorded picture is out of focus for \d+ seconds/)
  await expect(band.getByRole('button', { name: 'Play' })).toHaveCount(0)
  await snap(host, 'host-band-picture')
  await expect(guest.getByText(/focus|black/)).toHaveCount(0)
  for (const left of [1, 0]) {
    await button(host, 'It’s fine').first().click()
    await expect(button(host, 'It’s fine')).toHaveCount(left)
  }
  await expect(band).toContainText('You have everything', { timeout: 30_000 })
  await end(host, guest)
})
