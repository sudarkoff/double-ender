import { execFileSync } from 'node:child_process'
import { appendFileSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { button, fetchTakes, heading, joinAsGuest, joinAsHost, newSession, record, SECONDS, test } from './helpers.ts'

test.skip(process.platform !== 'darwin', 'The small disk is a Mac disk image')

test('a disk that fills up during a take loses nothing', async ({}, info) => {
  const [image, disk] = [info.outputPath('small.dmg'), info.outputPath('small-disk')]
  // On a full APFS disk not even a file can be deleted.
  execFileSync('hdiutil', ['create', '-quiet', '-size', '600m', '-fs', 'HFS+', '-volname', 'small', image])
  execFileSync('hdiutil', ['attach', '-quiet', image, '-mountpoint', disk, '-nobrowse'])
  try {
    const { host, sessionId, links: [link] } = await newSession('Sam')
    await joinAsHost(host)
    const { guest, guestBrowser } = await joinAsGuest('guest', link!, undefined, join(disk, 'profile'))
    await record(host, guest)
    await host.waitForTimeout(10 * SECONDS)
    // What is recorded now is only on the disk until the network is back.
    await guestBrowser.setOffline(true)
    await host.waitForTimeout(10 * SECONDS)
    // Again and again, because Chrome and the system give some space back.
    for (let i = 0; i < 25; i++) {
      for (const size of [1e6, 1e5, 4096]) {
        try {
          for (;;) appendFileSync(join(disk, 'filler'), Buffer.alloc(size, 1))
        } catch {}
      }
      await host.waitForTimeout(1 * SECONDS)
      if (i === 10) await guestBrowser.setOffline(false)
    }
    await button(host, 'Stop').click()
    await heading(guest, 'You’re in, not recording yet')
    await button(host, 'End the call').click()
    // With no space at all Chrome can't even read. Once there is some, the rest goes on without a reload.
    truncateSync(join(disk, 'filler'), 0)
    await heading(guest, /All done/)
    await heading(host, 'Everything is here')
    const [take] = await fetchTakes(sessionId)
    expect(take!.manifest.status).toBe('complete')
    await guestBrowser.close()
  } finally {
    execFileSync('hdiutil', ['detach', '-quiet', '-force', disk])
  }
})
