import { afterEach, expect, test, vi } from 'vitest'
import { isSafari, isSupported, openFile, removeFiles } from '../../web/lib/browser.ts'
import { mediaError } from '../../web/lib/screens.ts'

afterEach(() => void vi.unstubAllGlobals())

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15'
function browser(over: { ua?: string; touch?: number; brands?: string[]; mobile?: boolean; writes?: boolean; records?: boolean }) {
  const { ua = MAC, touch = 0, brands, mobile = false, writes = true, records = true } = over
  vi.stubGlobal('navigator', { userAgent: ua, maxTouchPoints: touch, ...(brands && { userAgentData: { mobile, brands: brands.map((brand) => ({ brand })) } }) })
  vi.stubGlobal('MediaRecorder', { isTypeSupported: () => records })
  vi.stubGlobal('FileSystemFileHandle', class {
    static {
      if (writes) Object.assign(this.prototype, { createWritable() {} })
    }
  })
  return [isSupported(), isSafari()]
}

test('Chrome, Edge and an up-to-date Safari on a Mac are supported', () => {
  expect(browser({ ua: 'Chrome/159 Safari/537.36', brands: ['Chromium', 'Google Chrome'] })).toEqual([true, false])
  expect(browser({ ua: 'Chrome/159 Safari/537.36', brands: ['Chromium'], mobile: true })).toEqual([false, false])
  expect(browser({})).toEqual([true, true])
  // Older ones can't record the sound, or can't hand over a file.
  expect(browser({ records: false })[0]).toBe(false)
  expect(browser({ writes: false })[0]).toBe(false)
  // An iPad says it's a Mac.
  expect(browser({ touch: 5 })).toEqual([false, false])
  expect(browser({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Version/26.0 Mobile/15E148 Safari/604.1', touch: 5 })[0]).toBe(false)
  expect(browser({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:150.0) Gecko/20100101 Firefox/150.0' })[0]).toBe(false)
  // An old Chrome without the newer way of asking.
  expect(browser({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/80.0 Safari/537.36' })[0]).toBe(false)
})

test('with a save window, the file goes where the person says', async () => {
  const out = new WritableStream<Uint8Array>()
  const showSaveFilePicker = vi.fn(async () => ({ createWritable: async () => out }))
  vi.stubGlobal('window', { showSaveFilePicker })
  const file = await openFile('cam_1.mp4', 's_1')
  expect(showSaveFilePicker).toHaveBeenCalledWith({ suggestedName: 'cam_1.mp4' })
  expect(file.out).toBe(out)
  await file.done()
})

/** The browser's own folder for this site. */
function folder(files: Record<string, number> = {}) {
  const written: string[] = []
  const names = new Map(Object.entries(files))
  const directory = {
    getFileHandle: async (name: string) => (names.set(name, Date.now()), {
      createWritable: async () => new WritableStream<Uint8Array>({ write: (b) => void written.push(new TextDecoder().decode(b)) }),
      getFile: async () => new File([written.join('')], name, { type: 'video/mp4' }),
    }),
    removeEntry: async (name: string) => void names.delete(name),
    async *values() {
      for (const [name, lastModified] of [...names]) yield { kind: 'file', name, getFile: async () => ({ lastModified }) }
    },
  }
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => directory } })
  return names
}

test('without one, the file is downloaded once it is complete', async () => {
  const names = folder()
  vi.stubGlobal('window', {})
  const link = { href: '', download: '', click: vi.fn() }
  vi.stubGlobal('document', { createElement: () => link })
  const urls = vi.spyOn(URL, 'createObjectURL')
  const file = await openFile('cam_1.mp4', 's_1')
  const writer = file.out.getWriter()
  await writer.write(new TextEncoder().encode('one '))
  await writer.write(new TextEncoder().encode('two'))
  await writer.close()
  expect(link.click).not.toHaveBeenCalled()
  await file.done()
  expect(link.click).toHaveBeenCalledOnce()
  expect(link).toMatchObject({ download: 'cam_1.mp4', href: expect.stringMatching(/^blob:/) })
  expect(await (urls.mock.calls[0]![0] as File).text()).toBe('one two')
  // Saving it again doesn't take up more room.
  await openFile('cam_1.mp4', 's_1')
  expect([...names.keys()]).toEqual(['s_1_cam_1.mp4'])
})

test('copies for downloads are cleared away after an hour, and at once when their session is deleted', async () => {
  const names = folder({ s_1_old: Date.now() - 61 * 60_000, s_1_new: Date.now() - 59 * 60_000, s_2_new: Date.now() })
  await removeFiles()
  expect([...names.keys()]).toEqual(['s_1_new', 's_2_new'])
  await removeFiles('s_1')
  expect([...names.keys()]).toEqual(['s_2_new'])
  // Not every browser has such a folder.
  vi.stubGlobal('navigator', {})
  await removeFiles()
})

test('how to allow the camera depends on the browser', () => {
  const blocked = new DOMException('', 'NotAllowedError')
  browser({ ua: 'Chrome/159 Safari/537.36', brands: ['Chromium'] })
  expect(mediaError(blocked)).toContain('Click the icon at the left of the address bar')
  browser({})
  expect(mediaError(blocked)).toBe('Your browser is blocking the camera or microphone. In the Safari menu at the top of the screen, open the settings for this website, allow both, and try again.')
})
