import { expect } from '@playwright/test'
import { button, end, fetchTakes, heading, killBrowser, openBrowser, openPage, record, SECONDS, startCall, test, TOKEN, URL } from './helpers.ts'

/** The spec asks for 5 minutes: OFFLINE_SECONDS=300 */
const OFFLINE = Number(process.env.OFFLINE_SECONDS ?? 40)

test('a guest without a network for a long time goes on recording, and nothing is lost', async () => {
  test.setTimeout((OFFLINE + 180) * SECONDS)
  const { host, guest, guestBrowser, sessionId } = await startCall()
  await record(host, guest)
  await host.waitForTimeout(6 * SECONDS)
  await guestBrowser.setOffline(true)
  await expect(guest.getByRole('status')).toContainText('You’re still being recorded', { timeout: 60 * SECONDS })
  await host.waitForTimeout(OFFLINE * SECONDS)
  await heading(guest, 'Recording')
  await guestBrowser.setOffline(false)
  await host.waitForTimeout(6 * SECONDS)
  await button(host, 'Stop').click()
  await heading(guest, 'You’re in, not recording yet')
  await end(host, guest)
  const [take] = await fetchTakes(sessionId)
  expect(take!.manifest.status).toBe('complete')
  for (const kind of ['cam', 'mic'] as const) {
    const tracks = take!.tracks('Sam', kind)
    expect(tracks).toHaveLength(1)
    const { chunks, startedAtMs } = tracks[0]!
    // Chrome sometimes makes a cam chunk of 8 seconds, so count the time and not the chunks.
    expect(chunks.at(-1)!.endMs - startedAtMs!).toBeGreaterThan((OFFLINE + 10) * SECONDS)
    for (const [i, chunk] of chunks.slice(1).entries()) expect(chunk.startMs).toBe(chunks[i]!.endMs)
  }
})

test('a guest’s browser is killed with pieces unsent: the host can finish without them, and the same link brings the rest', async () => {
  const { host, guest, guestBrowser, sessionId, link } = await startCall()
  await record(host, guest)
  await host.waitForTimeout(9 * SECONDS)
  await guestBrowser.setOffline(true)
  await host.waitForTimeout(13 * SECONDS)
  await killBrowser('guest')
  await expect(host.locator('.notice')).toContainText('Sam: Lost contact')
  await button(host, 'Stop').click()
  await button(host, 'End the call').click()
  await heading(host, 'Waiting for Sam')
  await button(host, 'Finish with what’s here').click()
  await heading(host, /^Missing \d+ seconds$|^Incomplete$/)
  const [partial] = await fetchTakes(sessionId)
  expect(partial!.manifest).toMatchObject({ status: 'partial' })
  // What is there is shown, and so is what is still to come.
  await expect(host.locator('.facts').first()).toContainText('Take 1')
  await expect(host.getByRole('progressbar', { name: 'Sam' })).toBeVisible()
  await expect(host.getByRole('progressbar', { name: 'George' })).toHaveCount(0)
  let asked = 0
  host.on('request', (request) => void (asked += Number(request.url().endsWith('/stats'))))

  const again = await openPage(await openBrowser('guest'), link)
  await heading(again, /All done/)
  // Nothing that was on the disk is missing now. The take stays incomplete, because Sam wasn't recorded up to Stop.
  const rest = async () => (await fetchTakes(sessionId))[0]!.tracks('Sam', 'cam')[0]!.chunks.length
  await expect.poll(rest, { timeout: 60 * SECONDS }).toBeGreaterThan(partial!.tracks('Sam', 'cam')[0]!.chunks.length)
  const [take] = await fetchTakes(sessionId)
  expect(take!.report.match(/missing: none/g)).toHaveLength(4)
  await heading(host, 'Incomplete')
  await expect(host.getByRole('progressbar')).toHaveCount(0)
  // Once when the rest was in, and not with each piece of it.
  expect(asked).toBeGreaterThan(0)
  expect(asked).toBeLessThan(4)
})

test('when the host deletes the session, the guest’s computer keeps nothing', async ({ request }) => {
  const { host, guest, sessionId, link } = await startCall()
  await record(host, guest)
  await host.waitForTimeout(6 * SECONDS)
  await request.delete(`${URL}/host/api/sessions/${sessionId}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  await heading(guest, 'This recording was deleted')
  await heading(host, 'This session was deleted')
  const kept = () => guest.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open('double-ender')
      open.onsuccess = () => resolve(open.result)
    })
    const count = await new Promise<number>((resolve) => {
      const all = db.transaction('data').objectStore('data').count()
      all.onsuccess = () => resolve(all.result)
    })
    return [count, Object.keys(localStorage).filter((k) => k.startsWith('member:')).length]
  })
  await expect.poll(kept).toEqual([0, 0])
  await guest.goto(link)
  await heading(guest, 'This recording was deleted')
})
