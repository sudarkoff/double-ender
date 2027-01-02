import { type BrowserContext, expect, type Page } from '@playwright/test'
import { endCall, agree, button, fetchTakes, heading, joinAsGuest, joinAsHost, newSession, openBrowser, openPage, probe, record, SECONDS, snap, startCall, test, type TestWindow, TOKEN, URL } from './helpers.ts'

const line = (host: Page, name: string) => host.locator('.people li').filter({ hasText: name })
const row = (host: Page, sessionId: string) => host.locator('.sessions li').filter({ has: host.locator(`a[href="/host/${sessionId}"]`) })
const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText())

test('the host removes a guest and lets them back in with a new link', async () => {
  const { hostBrowser, host, guestBrowser, guest, link } = await startCall()
  host.setDefaultTimeout(20 * SECONDS)
  // Chrome takes back every permission that isn't in the list, and with it the camera.
  await hostBrowser.grantPermissions(['camera', 'microphone', 'clipboard-read', 'clipboard-write'], { origin: URL })
  const sam = line(host, 'Sam')
  await expect(line(host, 'George').getByRole('button', { name: 'Hosts can’t be removed' })).toBeDisabled()
  await button(host, 'Copy Sam’s link').click()
  await expect.poll(() => copied(host)).toBe(link)
  // The same three buttons are on every line, one below the other, and those that do nothing are off.
  const columns = (name: string) => line(host, name).getByRole('button').evaluateAll((all) => all.map((b) => Math.round(b.getBoundingClientRect().x)))
  expect(await columns('George')).toHaveLength(3)
  expect(await columns('George')).toEqual(await columns('Sam'))
  const off = (name: string) => line(host, name).getByRole('button').evaluateAll((all) => (all as HTMLButtonElement[]).map((b) => b.disabled))
  expect([await off('George'), await off('Sam')]).toEqual([[true, false, true], [false, false, false]])

  await button(host, 'Remove Sam from the call').click()
  await expect(sam).toContainText('Remove Sam? They leave the call and their link stops working.')
  await expect(button(host, 'Keep')).toBeFocused()
  await snap(host, 'host-remove')
  await button(host, 'Keep').click()
  await expect(sam).toContainText('Ready')
  await button(host, 'Remove Sam from the call').click()
  await sam.getByRole('button', { name: 'Remove Sam', exact: true }).click()
  await expect(sam).toContainText('Removed')
  await heading(guest, 'This link doesn’t work')
  await expect(button(host, 'Copy Sam’s link')).toHaveCount(0)
  expect(await off('Sam')).toEqual([false, true, true])
  await snap(host, 'host-removed')
  await guest.goto(link)
  await heading(guest, 'This link doesn’t work')

  await button(host, 'Copy a new link').click()
  await expect(sam.getByRole('button').first()).toHaveAccessibleName('Copied')
  await expect(sam.getByRole('button').first()).toBeFocused()
  const renewed = await copied(host)
  expect(renewed).not.toBe(link)
  await expect(button(host, 'Remove Sam from the call')).toBeVisible()
  const again = await openPage(guestBrowser, renewed)
  await agree(again)
  await button(again, 'Join George').click()
  await expect(sam).toContainText('Ready')
  // The link that was just made is the one that is copied from now on.
  await button(host, 'Copy Sam’s link').click()
  await expect(button(host, 'Copied')).toBeVisible()
  expect(await copied(host)).toBe(renewed)

  // It was renewed on another computer, so the one this browser remembers would be dead.
  await host.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('link:'))!
    localStorage.setItem(key, localStorage.getItem(key)!.replace(/.{32}$/, '0'.repeat(32)))
  })
  await button(host, 'Copy a new link for Sam').click()
  await expect(button(host, 'Copied')).toBeVisible()
  const fresh = await copied(host)
  expect(fresh).not.toContain('0'.repeat(32))
  expect((await fetch(fresh.replace('/guest/', '/guest/api/'))).status).toBe(200)
})

test('a guest who was put out comes back at once, while the old tab still sends, and nothing is lost', async () => {
  const { host, guestBrowser, guest, sessionId } = await startCall()
  await guest.route('**/chunks/**', (route) => route.abort())
  await record(host, guest)
  await host.waitForTimeout(9 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  // The page doesn't offer this for someone who was recorded, but the server still does it.
  await host.evaluate(async (id) => {
    const headers = { Authorization: `Bearer ${localStorage.getItem('hostToken')}` }
    const person = Object.keys(localStorage).find((k) => k.startsWith('link:'))!
    await fetch(`/host/api/sessions/${id}/invites/${person.slice(5)}`, { method: 'DELETE', headers })
    localStorage.removeItem(person)
  }, sessionId)
  await heading(guest, 'Keep this open')

  await button(host, 'Copy a new link').click()
  await expect(button(host, 'Copy Sam’s link')).toBeVisible()
  // The list can show the change a moment before the new link is saved.
  const savedLink = () => host.evaluate(() => localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith('link:')) ?? ''))
  await expect.poll(savedLink).toBeTruthy()
  const renewed = (await savedLink())!
  const again = await openPage(guestBrowser, renewed)
  await agree(again)
  await button(again, 'Join George').click()
  await expect(line(host, 'Sam')).toContainText('Ready')
  await record(host, again)
  await host.waitForTimeout(6 * SECONDS)
  await guest.unroute('**/chunks/**')
  // The old tab has sent everything, and stays open.
  await heading(guest, 'This link doesn’t work')
  await host.waitForTimeout(6 * SECONDS)
  await button(host, 'Stop').click()
  await endCall(host)
  await heading(again, /All done/)
  await heading(host, 'Everything is here')
  const takes = await fetchTakes(sessionId, 2)
  expect(takes.map((t) => t.manifest.status)).toEqual(['complete', 'complete'])
})

test('an upload that keeps failing for 5 minutes offers the files, and still goes on', async () => {
  test.setTimeout(600 * SECONDS)
  const { host, guest } = await startCall()
  await record(host, guest)
  await guest.route('**/chunks/**', (route) => route.abort())
  await host.waitForTimeout(9 * SECONDS)
  await button(host, 'Stop').click()
  await endCall(host)
  await heading(guest, 'Keep this open')
  await expect(guest.getByText('Your computer is still sending it to George')).toBeVisible()
  await expect(button(guest, 'Save the video')).toBeVisible({ timeout: 330 * SECONDS })
  await expect(guest.getByText('The upload isn’t getting through. We’ll keep trying. If you can’t wait, save these files and send them to George.')).toBeVisible()
  await expect(guest.getByText('Trying again')).toBeVisible()
  await expect(guest.getByText('Your computer is still sending it to George')).toBeHidden()
  await snap(guest, 'guest-failing')
  const refused = guest.getByText('That file couldn’t be saved. The disk may be too full. Make some room and try again.')
  await guest.evaluate(() => {
    window.showSaveFilePicker = async () => Promise.reject(new DOMException('full', 'QuotaExceededError'))
  })
  await button(guest, 'Save the video').click()
  await expect(refused).toBeVisible()
  await guest.evaluate(() => {
    window.showSaveFilePicker = async () => ({ createWritable: async () => new WritableStream() })
  })
  await button(guest, 'Save the video').click()
  await expect(button(guest, 'Save the video again')).toBeVisible()
  await expect(refused).toBeHidden()
  // Safari has no window for saving, so there it is a download.
  await guest.evaluate(() => void (window.showSaveFilePicker = undefined))
  const [download] = await Promise.all([guest.waitForEvent('download'), button(guest, 'Save the sound').click()])
  expect(download.suggestedFilename()).toMatch(/^mic_.+\.webm$/)
  expect(Number(probe('stream=codec_type', await download.path()).split('\n').filter((t) => t === 'audio').length)).toBe(1)
  await guest.unroute('**/chunks/**')
  await heading(guest, /All done/)
  await expect(guest.getByText('George has your whole recording')).toBeVisible()
  await heading(host, 'Everything is here')
})

test('a sign-in that has run out asks to sign in again, but never during a take', async () => {
  const { hostBrowser, host, guest } = await startCall()
  await hostBrowser.route('**/host/api/**', (route) => route.fulfill({ status: 302, headers: { Location: 'https://sign-in.example/' } }))
  await record(host, guest)
  await host.waitForTimeout(3 * SECONDS)
  await heading(host, 'Recording')
  await button(host, 'Stop').click()
  await button(host, 'Add a guest').click()
  await host.getByLabel('Name of the new guest').fill('Mike')
  await button(host, 'Add and copy link').click()
  await heading(host, 'Sign in again')
  await snap(host, 'host-signed-out')
  await hostBrowser.unroute('**/host/api/**')
  await button(host, 'Sign in').click()
  // Straight back in the call, and nobody was added.
  await expect(host.locator('.people li')).toHaveCount(2)
  await expect(line(host, 'Sam')).toContainText('Ready')
})

test('people in one room record without a guest', async () => {
  const { host, sessionId, links } = await newSession()
  expect(links).toEqual([])
  await button(host, 'Join').click()
  await expect(line(host, 'George')).toContainText('Ready')
  await record(host)
  await expect(button(host, 'Side by side')).toHaveCount(0)
  await snap(host, 'host-alone')
  await host.waitForTimeout(6 * SECONDS)
  await button(host, 'Stop').click()
  await endCall(host)
  await heading(host, 'Everything is here')
  const [take] = await fetchTakes(sessionId)
  expect(take!.manifest).toMatchObject({ status: 'complete', participants: [{ role: 'host' }] })
  expect(take!.tracks('George', 'mic')).toHaveLength(1)
  expect(take!.tracks('George', 'cam')).toHaveLength(1)
  // The numbers of what was recorded.
  await expect(host.locator('.lead')).toHaveText(/^The take is ready\. \d+ seconds, \d+ MB\.$/)
  await expect(host.locator('.facts').first()).toContainText(/Take 1.*[AP]M0:\d\d/)
  await expect(host.locator('.facts').last()).toContainText(/George\d+p, \d+ fps\d+ MB/)
  await snap(host, 'host-numbers')
  await host.getByRole('link', { name: 'All sessions' }).click()
  await heading(host, 'Sessions')
  await expect(row(host, sessionId)).toContainText(/\d+ secondsComplete/)
  await expect(row(host, sessionId)).not.toContainText('Created')
})

test('a new session starts with the links, and the camera stays off until the host wants it', async () => {
  const { host, hostBrowser, sessionId, links } = await newSession('Sam', 'Kim')
  const cameras = () => host.evaluate(() => (window as unknown as Partial<TestWindow>).testStream?.getTracks().map((t) => t.readyState))
  await heading(host, 'Automatic test, please don’t open')
  await expect(line(host, 'Sam')).toContainText('Hasn’t opened the link yet')
  await hostBrowser.grantPermissions(['clipboard-read', 'clipboard-write', 'camera', 'microphone'])
  await button(host, 'Copy Kim’s link').click()
  await expect(button(host, 'Copied')).toBeVisible()
  expect(links).toContain(await host.evaluate(() => navigator.clipboard.readText()))
  await expect(button(host, 'Copy Kim’s link')).toBeVisible()
  await expect(button(host, 'Set up camera and mic')).toBeInViewport({ ratio: 1 })
  await snap(host, 'host-links')
  expect(await cameras()).toBeUndefined()

  const { guest } = await joinAsGuest('guest', links[0]!)
  const name = await line(host, 'Ready').locator('.name').textContent()
  expect(['Sam', 'Kim']).toContain(name)

  await button(host, 'Set up camera and mic').click()
  await heading(host, 'Look and sound OK?')
  await expect(host.locator('main')).toContainText('Automatic test, please don’t open')
  await expect(button(host, 'Join')).toBeEnabled()
  await snap(host, 'host-setup')
  await button(host, 'Back to Invites').click()
  await expect(button(host, 'Copy Sam’s link')).toBeVisible()
  await expect.poll(cameras).toEqual(['ended', 'ended'])

  // From the list it opens on the links too. Once in the call, a reload goes straight back there.
  await host.getByRole('link', { name: 'All sessions' }).click()
  await expect(row(host, sessionId)).toContainText('Created')
  await row(host, sessionId).getByRole('link').click()
  await joinAsHost(host)
  await heading(guest, 'You’re in, not recording yet')
  await expect(button(host, 'Record')).toBeVisible()
  await host.reload()
  await expect(button(host, 'Record')).toBeVisible()
})

test('on another computer the page says that a new link replaces the old one', async () => {
  const { sessionId } = await newSession('Sam')
  const laptop = await openBrowser('laptop')
  await laptop.grantPermissions(['clipboard-read', 'clipboard-write', 'camera', 'microphone'])
  await laptop.addInitScript((token) => localStorage.setItem('hostToken', token), TOKEN)
  const host = await openPage(laptop, `${URL}/host/${sessionId}`)
  await expect(line(host, 'Sam')).toContainText('This computer doesn’t have their link. A new one replaces it.')
  await button(host, 'Copy a new link').focus()
  await host.keyboard.press('Enter')
  await expect(button(host, 'Copied')).toBeVisible()
  await expect(button(host, 'Copy Sam’s link')).toBeVisible()
  await expect(line(host, 'Sam')).not.toContainText('replaces')
  const link = await host.evaluate(() => navigator.clipboard.readText())
  const guest = await openPage(await openBrowser('guest'), link)
  await expect(guest.getByRole('checkbox')).toBeVisible()
})

test('a long title without spaces stays inside a narrow window', async () => {
  const { host } = await newSession('Sam')
  await host.setViewportSize({ width: 390, height: 800 })
  await button(host, 'Rename the session').click()
  await host.getByLabel('New name for the session').fill('x'.repeat(200))
  await button(host, 'Save').click()
  await heading(host, 'x'.repeat(200))
  expect(await host.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
})

/** How much of each camera's picture can be seen, from 0 to 1. */
const seen = (page: Page) => page.locator('.tile video').evaluateAll((videos) => (videos as HTMLVideoElement[]).map((v) => {
  const { width, height } = v.parentElement!.getBoundingClientRect()
  const [box, picture] = [width / height, v.videoWidth / v.videoHeight]
  return getComputedStyle(v).objectFit === 'contain' ? 1 : Math.min(box / picture, picture / box)
}))

test('every screen shows all that the camera sees, in windows of any shape', async () => {
  const everything = async (page: Page, name: string) => {
    for (const [shape, size] of Object.entries({ wide: { width: 1500, height: 620 }, normal: { width: 1280, height: 800 }, narrow: { width: 700, height: 1000 } })) {
      await page.setViewportSize(size)
      await expect.poll(async () => (await seen(page)).filter((part) => !(part > 0.99)), `${name}, ${shape}`).toEqual([])
      expect(await seen(page)).not.toEqual([])
      await snap(page, `whole-${name}-${shape}`)
    }
  }
  const { host } = await newSession('Sam')
  await button(host, 'Set up camera and mic').click()
  await expect(button(host, 'Join')).toBeEnabled()
  await everything(host, 'setup')
  await button(host, 'Join').click()
  await expect(line(host, 'George')).toContainText('Ready')
  await everything(host, 'ready')
  await record(host)
  await everything(host, 'recording')
  // The small picture in the corner shows everything too.
  await host.locator('.tile').evaluate((tile) => tile.classList.add('corner'))
  await everything(host, 'corner')
  await button(host, 'Stop').click()
})

test('during a take the pictures take up nearly the whole window, and full screen turns on and off', async () => {
  const { host, guest } = await startCall()
  await record(host, guest)
  /** The part of the window that the large pictures cover, without the one in the corner. */
  const covered = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.tile:not(.corner)')]
    .map((tile) => (tile.querySelector('.frame') ?? tile).getBoundingClientRect())
    .reduce((sum, { width, height }) => sum + width * height, 0) / (innerWidth * innerHeight))
  // The screen lights the faces, so it may not have a color.
  for (const page of [host, guest]) expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(0, 0, 0)')
  const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth)
  // A MacBook in full screen, and a normal window on it.
  for (const [name, height, least] of [['full', 924, 0.88], ['window', 800, 0.79]] as const) {
    for (const page of [host, guest]) {
      await page.setViewportSize({ width: 1470, height })
      await expect.poll(() => covered(page)).toBeGreaterThan(least)
      expect(await fits(page)).toBe(true)
    }
    await snap(host, `take-host-${name}`)
    await snap(guest, `take-guest-${name}`)
  }
  await button(host, 'Side by side').click()
  await expect(host.locator('.corner')).toHaveCount(0)
  await snap(host, 'take-host-side')
  await host.setViewportSize({ width: 600, height: 900 })
  await expect(button(host, 'Stop')).toBeInViewport({ ratio: 1 })
  await snap(host, 'take-host-narrow')

  await button(host, 'Full screen').click()
  await expect(button(host, 'Exit full screen')).toBeVisible()
  await button(host, 'Exit full screen').click()
  await button(host, 'Full screen').click()
  await expect(button(host, 'Exit full screen')).toBeVisible()
  await button(host, 'Stop').click()
  await expect(button(host, 'Record')).toBeVisible()
  await expect.poll(() => host.evaluate(() => document.fullscreenElement)).toBeNull()
})

test('people check their name before they join, and the host can rename anyone until they are recorded', async () => {
  const { host, sessionId, links } = await newSession('Sam')
  await button(host, 'Set up camera and mic').click()
  const field = (page: Page) => page.getByLabel('Your name on the recording')
  await expect(field(host)).toHaveValue('George')
  await button(host, 'Join').click()

  const guest = await openPage(await openBrowser('guest'), links[0]!)
  await agree(guest)
  await expect(field(guest)).toHaveValue('Sam')
  await expect(button(guest, 'Join George')).toBeEnabled()
  // Somebody else's correction shows up as long as nothing was typed.
  await host.getByRole('button', { name: 'Rename Sam' }).click()
  await host.getByLabel('New name for Sam').fill('Samuel')
  await host.getByLabel('New name for Sam').press('Enter')
  await expect(field(guest)).toHaveValue('Samuel')
  await snap(guest, 'names-setup')
  await field(guest).fill(' ')
  await button(guest, 'Join George').click()
  await expect(guest.getByRole('alert')).toHaveText('Type your name first.')
  await field(guest).fill('Samantha')
  await guest.route('**/name', (route) => route.abort())
  await button(guest, 'Join George').click()
  await expect(guest.getByRole('alert')).toHaveText('Your name couldn’t be saved. Try again.')
  await guest.unroute('**/name')
  // What the server says while they are being recorded.
  await guest.route('**/name', (route) => route.fulfill({ status: 409 }))
  await button(guest, 'Join George').click()
  await expect(guest.getByRole('alert')).toContainText('you’re still Samuel. Press Join George to go on.')
  await expect(field(guest)).toHaveValue('Samuel')
  await guest.unroute('**/name')
  await field(guest).fill('Samantha')
  await field(guest).press('Enter')
  await heading(guest, 'You’re in, not recording yet')
  await expect(line(host, 'Samantha')).toContainText('Ready')

  await host.getByRole('button', { name: 'Rename George' }).click()
  const typed = host.getByLabel('New name for George')
  await expect(typed).toBeFocused()
  await typed.fill('George S')
  // News about others must not disturb the typing.
  await host.waitForTimeout(6 * SECONDS)
  await expect(typed).toHaveValue('George S')
  await expect(typed).toBeFocused()
  await snap(host, 'names-rename')
  await button(host, 'Save').click()
  await expect(host.locator('.tile .who', { hasText: 'George S' })).toBeVisible()
  await host.getByRole('button', { name: 'Rename Samantha' }).click()
  await host.getByLabel('New name for Samantha').press('Escape')
  await expect(host.getByRole('button', { name: 'Rename Samantha' })).toBeFocused()
  await expect(line(host, 'Samantha')).toContainText('Ready')

  await record(host, guest)
  await host.waitForTimeout(6 * SECONDS)
  await button(host, 'Stop').click()
  // The files carry their names now.
  await expect(line(host, 'Samantha')).toBeVisible()
  await expect(host.locator('.people button:enabled')).toHaveCount(1)
  await expect(button(host, 'Can’t rename: Samantha is already in a take')).toBeDisabled()
  await endCall(host)
  await heading(guest, /All done/)
  await expect(guest.getByText('George S has your whole recording. Thank you, Samantha.')).toBeVisible()
  await heading(host, 'Everything is here')
  const [take] = await fetchTakes(sessionId)
  expect(take!.manifest.participants.map((p) => p.name)).toEqual(['George S', 'Samantha'])
})

test('the host adds a guest in the middle of the call, and renames the session before and after it', async () => {
  const { hostBrowser, host, guest, sessionId } = await startCall()
  await hostBrowser.grantPermissions(['camera', 'microphone', 'clipboard-read', 'clipboard-write'], { origin: URL })
  await expect(host).toHaveTitle('Green room')
  const name = host.getByLabel('Name of the new guest')
  await button(host, 'Add a guest').click()
  await expect(name).toBeFocused()
  await name.press('Escape')
  await expect(button(host, 'Add a guest')).toBeFocused()
  await button(host, 'Add a guest').click()
  await name.fill('Mike')
  await snap(host, 'green-room-adding')
  await name.press('Enter')
  await expect(line(host, 'Mike')).toContainText('Link copied. Send it to Mike')
  await snap(host, 'green-room-added')
  // Record is beside the pictures, halfway down, and adding someone didn't move it out of the window.
  const middle = async (selector: string) => {
    const box = (await host.locator(selector).boundingBox())!
    return { x: box.x, right: box.x + box.width, y: box.y + box.height / 2 }
  }
  const [record1, tiles] = [await middle('.round:visible'), await middle('.tiles')]
  expect(record1.x).toBeGreaterThan(tiles.right)
  expect(Math.abs(record1.y - tiles.y)).toBeLessThan(1)
  await expect(button(host, 'Record')).toBeInViewport({ ratio: 1 })
  const { guest: mike } = await joinAsGuest('guest-mike', await copied(host))
  await expect(line(host, 'Mike')).toContainText('Ready')
  await expect(host.locator('.tile .who', { hasText: 'Mike' })).toBeVisible()
  // The third is the last one.
  await button(host, 'Add a guest').click()
  await name.fill('Kim')
  await button(host, 'Add and copy link').click()
  await expect(line(host, 'Kim')).toBeVisible()
  await expect(button(host, 'Add a guest')).toBeHidden()

  const rename = async (title: string) => {
    await button(host, 'Rename the session').click()
    await host.getByLabel('New name for the session').fill(title)
    await host.getByLabel('New name for the session').press('Enter')
    await expect(host.locator('.title')).toContainText(title)
  }
  await rename('Three friends')
  await record(host, guest, mike)
  await host.waitForTimeout(6 * SECONDS)
  await button(host, 'Stop').click()
  // Only Kim wasn't recorded.
  await expect(line(host, 'Sam')).toBeVisible()
  await expect(host.getByRole('button', { name: /^(Rename|Remove) (Kim|Sam|Mike|George)/ })).toHaveCount(2)
  await snap(host, 'green-room-later')
  await endCall(host)
  await heading(host, 'Everything is here')
  await expect(host).toHaveTitle('Wrap-up: all here')
  await rename('Episode 12')
  await snap(host, 'wrap-up')
  await host.getByRole('link', { name: 'All sessions' }).click()
  await expect(row(host, sessionId)).toContainText('Episode 12')
  const [take] = await fetchTakes(sessionId)
  expect(take!.manifest).toMatchObject({ status: 'complete' })
  expect(take!.manifest.participants.map((p) => p.name)).toEqual(['George', 'Sam', 'Mike'])
})

test('the host sees both sides of a two-channel microphone, and when they are the same', async () => {
  const { host, hostBrowser, links } = await newSession('Sam')
  // One voice on each side, or the same on both, or only one channel. The test changes it while it runs.
  const twoMics = (browser: BrowserContext) => browser.addInitScript(() => {
    const devices = navigator.mediaDevices
    const original = devices.getUserMedia.bind(devices)
    devices.getUserMedia = async (constraints) => {
      const stream = await original(constraints)
      const audio = new AudioContext()
      const sides = new ChannelMergerNode(audio, { numberOfInputs: 2 })
      const output = new MediaStreamAudioDestinationNode(audio, { channelCount: 2 })
      sides.connect(output)
      const [left, right] = [300, 500].map((frequency) => {
        const tone = new OscillatorNode(audio, { frequency })
        tone.start()
        return tone
      }) as [OscillatorNode, OscillatorNode]
      const volumes = [0.5, 0.02].map((gain) => new GainNode(audio, { gain })) as [GainNode, GainNode]
      left.connect(volumes[0]).connect(sides, 0, 0)
      right.connect(volumes[1]).connect(sides, 0, 1)
      Object.assign(window, { sameOnBoth: () => { volumes[1].disconnect(); volumes[0].connect(sides, 0, 1) } })
      return new MediaStream([...stream.getVideoTracks(), ...output.stream.getAudioTracks()])
    }
  })
  await twoMics(hostBrowser)
  await host.reload()
  await button(host, 'Set up camera and mic').click()
  const level = (page: Page, side: string) => page.getByRole('progressbar', { name: `${side} microphone level` })
  const percent = async (side: string) => Number(await level(host, side).getAttribute('aria-valuenow'))
  const note = /Left and right are the same sound/
  await expect(level(host, 'Left')).toBeVisible()
  await expect.poll(() => percent('Left')).toBeGreaterThan(80)
  expect(await percent('Right')).toBeLessThan(60)
  await expect(host.getByText(note)).toBeHidden()
  await expect(host.getByText('Your mic', { exact: true })).toBeHidden()
  await snap(host, 'meters-separate')
  await host.evaluate(() => (window as unknown as { sameOnBoth(): void }).sameOnBoth())
  await expect(host.getByText(note)).toBeVisible()
  await expect.poll(() => percent('Right')).toBeGreaterThan(80)
  await snap(host, 'meters-same')

  // A guest has one microphone, so the note would only confuse them.
  const guestBrowser = await openBrowser('guest')
  await twoMics(guestBrowser)
  const guest = await openPage(guestBrowser, links[0]!)
  await agree(guest)
  await expect(level(guest, 'Left')).toBeVisible()
  await guest.evaluate(() => (window as unknown as { sameOnBoth(): void }).sameOnBoth())
  await guest.waitForTimeout(3 * SECONDS)
  await expect(guest.getByText(note)).toBeHidden()
})

test('a camera of another shape fills the room there is, too', async () => {
  const { host, hostBrowser } = await newSession()
  await hostBrowser.addInitScript(() => {
    const devices = navigator.mediaDevices
    const original = devices.getUserMedia.bind(devices)
    devices.getUserMedia = async (constraints) => {
      const stream = await original(constraints)
      const canvas = Object.assign(document.createElement('canvas'), { width: 960, height: 720 })
      const context = canvas.getContext('2d')!
      setInterval(() => context.fillRect(0, 0, 960, 720), 33)
      return new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...stream.getAudioTracks()])
    }
  })
  await host.reload()
  await button(host, 'Join').click()
  await expect(line(host, 'George')).toContainText('Ready')
  await record(host)
  await host.setViewportSize({ width: 1470, height: 800 })
  const shape = () => host.locator('.frame').evaluate((frame) => {
    const { width, height } = frame.getBoundingClientRect()
    return [Math.round((100 * width) / height), Math.round(document.querySelector('.tiles')!.clientHeight - height)]
  })
  await expect.poll(shape).toEqual([133, 0])
  await button(host, 'Stop').click()
})

test('a camera that slows down is told to the guest and the host, and a reload fixes it', async () => {
  const { host, guest } = await startCall(async (browser) => void await browser.addInitScript(() => {
    const devices = navigator.mediaDevices
    const original = devices.getUserMedia.bind(devices)
    const pace = Object.assign(window, { framesPerSecond: 30 })
    devices.getUserMedia = async (constraints) => {
      const stream = await original(constraints)
      const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 })
      const context = canvas.getContext('2d')!
      const draw = () => {
        context.fillStyle = `hsl(${(performance.now() / 20) % 360} 60% 50%)`
        context.fillRect(0, 0, 1280, 720)
        setTimeout(draw, 1000 / pace.framesPerSecond)
      }
      draw()
      return new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...stream.getAudioTracks()])
    }
  }))
  const warning = guest.getByText('Your camera has slowed down. Reload this page to fix it. The recording so far is safe.')
  const problem = host.locator('.notice')
  await record(host, guest)
  await host.waitForTimeout(9 * SECONDS)
  await expect(warning).toBeHidden()
  await expect(host.getByText('Everyone is being saved')).toBeVisible()
  await expect(problem).toBeHidden()
  await guest.evaluate(() => Object.assign(window, { framesPerSecond: 2 }))
  await expect(warning).toBeVisible({ timeout: 30 * SECONDS })
  await expect(problem.getByRole('status')).toHaveText('Sam’s camera has slowed down. Ask them to reload the page')
  await expect(host.getByText('George is being saved')).toBeVisible()
  await snap(guest, 'guest-slow')
  await snap(host, 'host-slow')
  await guest.reload()
  await heading(guest, 'Recording')
  await expect(host.getByText('Everyone is being saved')).toBeVisible()
  await expect(problem).toBeHidden()
  await expect(warning).toBeHidden()
  await button(host, 'Stop').click()
  await endCall(host)
  await heading(guest, /All done/)
  // The reload may have cost the piece that was being recorded, but nothing else.
  await expect(host.getByText('The take is ready.')).toBeVisible({ timeout: 60 * SECONDS })
})

test('a session without takes can be deleted from the list, and one with a take can’t', async () => {
  const { host, hostBrowser, sessionId } = await newSession()
  await button(host, 'Join').click()
  await expect(button(host, 'Record')).toBeEnabled()
  const list = await openPage(hostBrowser, `${URL}/host`)
  const mine = row(list, sessionId)
  const remove = mine.getByRole('button', { name: 'Delete Automatic test' })
  const before = (await remove.boundingBox())!
  await remove.click()
  await expect(mine.getByRole('button', { name: 'Keep' })).toBeFocused()
  // Pressing twice by accident deletes nothing.
  const keep = (await mine.getByRole('button', { name: 'Keep' }).boundingBox())!
  expect([keep.y, keep.x + keep.width]).toEqual([before.y, before.x + before.width])
  await snap(list, 'sessions-delete')
  await mine.getByRole('button', { name: 'Keep' }).click()
  await expect(remove).toBeFocused()
  // The list is from before the take.
  await record(host)
  await remove.click()
  await mine.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(mine).toContainText('It has a take now, so it stays.')
  await host.waitForTimeout(5 * SECONDS)
  await button(host, 'Stop').click()
  await endCall(host)
  await heading(host, 'Everything is here')
  await list.reload()
  await expect(mine.getByRole('button', { name: 'Can’t delete: this session has takes' })).toBeDisabled()

  await button(list, 'New session').click()
  await list.getByLabel('What is it about?').fill('A mistake')
  await button(list, 'Create session').click()
  await list.waitForURL(/\/host\/.+/)
  const mistake = list.url().split('/').pop()!
  await list.goto(`${URL}/host`)
  await snap(list, 'sessions')
  await row(list, mistake).getByRole('button', { name: 'Delete A mistake' }).click()
  await row(list, mistake).getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(row(list, mistake)).toHaveCount(0)
  await expect(mine).toBeVisible()
  await list.reload()
  await expect(mine).toBeVisible()
  await expect(row(list, mistake)).toHaveCount(0)
  await list.goto(`${URL}/host/${mistake}`)
  await heading(list, 'This session was deleted')
})
