declare global {
  interface Window {
    /** Not in Safari. */
    showSaveFilePicker?(options: { suggestedName: string }): Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>
  }
}

const DAY_MS = 24 * 3600_000

/** On a Mac. An iPad says that it is one too, but it has a touch screen. */
export const isSafari = () =>
  /Macintosh.*Version\/[\d.]+ Safari\//.test(navigator.userAgent) && navigator.maxTouchPoints === 0

/** This page needs Chrome's or Safari's recorder, and a computer that stays awake. */
export function isSupported(): boolean {
  const { userAgentData } = navigator as { userAgentData?: { mobile: boolean; brands: { brand: string }[] } }
  if (userAgentData) return !userAgentData.mobile && userAgentData.brands.some((b) => b.brand === 'Chromium')
  // Safari learned to record this kind of sound in 18.4, and to write files this way in 26.
  return isSafari() && MediaRecorder.isTypeSupported('audio/webm;codecs=opus') && 'createWritable' in FileSystemFileHandle.prototype
}

/** A file for the person to keep. Call `done` once everything is written and `out` is closed. */
export async function openFile(name: string): Promise<{ out: WritableStream<Uint8Array>; done(): Promise<void> }> {
  if (window.showSaveFilePicker) {
    const file = await window.showSaveFilePicker({ suggestedName: name })
    return { out: await file.createWritable(), done: async () => {} }
  }
  // It can be larger than the memory, so it is put together on the disk first.
  const folder = await navigator.storage.getDirectory()
  const file = await folder.getFileHandle(`${crypto.randomUUID()}_${name}`, { create: true })
  return {
    out: await file.createWritable(),
    async done() {
      const link = document.createElement('a')
      link.href = URL.createObjectURL(await file.getFile())
      link.download = name
      link.click()
    },
  }
}

/** Nothing tells when a download is over, so its source stays for a day. */
export async function clearOldFiles(): Promise<void> {
  const folder = await navigator.storage?.getDirectory?.()
  if (!folder) return
  for await (const file of folder.values()) {
    if (file.kind === 'file' && (await (file as FileSystemFileHandle).getFile()).lastModified < Date.now() - DAY_MS) await folder.removeEntry(file.name)
  }
}
