type Child = Node | string | false | null | undefined
interface Props {
  className?: string
  type?: string
  name?: string
  value?: string
  href?: string
  role?: string
  placeholder?: string
  maxLength?: number
  checked?: boolean
  disabled?: boolean
  required?: boolean
  muted?: boolean
  autoplay?: boolean
  playsInline?: boolean
  data?: Record<string, string>
  /** What a screen reader says. */
  label?: string
}

/** Makes an element. Text children are never read as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const { data, label, ...rest } = props
  const element = Object.assign(document.createElement(tag), rest)
  Object.assign(element.dataset, data)
  if (label) element.setAttribute('aria-label', label)
  element.append(...children.filter((c) => c !== false && c !== null && c !== undefined))
  return element
}

export type Tone = 'calm' | 'recording' | 'uploading' | 'done'

/** One screen. `update` runs on every change while it shows. */
export interface Screen {
  tone: Tone
  /** For the browser tab. */
  title: string
  element: HTMLElement
  update?(): void
  /** Runs when another screen takes over. */
  close?(): void
}

/** Shows the screen with this name, building it only when it wasn't showing. */
export class Stage {
  #name = ''
  #screen: Screen | undefined

  show(name: string, build: () => Screen): void {
    if (name !== this.#name) {
      this.#screen?.close?.()
      this.#name = name
      this.#screen = build()
      document.body.dataset.tone = this.#screen.tone
      document.title = this.#screen.title
      this.#screen.element.classList.add('page')
      document.body.replaceChildren(this.#screen.element)
    }
    this.#screen?.update?.()
  }
}

export const setText = (element: HTMLElement, text: string) => {
  if (element.textContent !== text) element.textContent = text
}

/** A button that can't be pressed again until its work is done. Failures go to `onError`. */
export function action(text: string, className: string, work: () => unknown, onError: (error: unknown) => void): HTMLButtonElement {
  const button = h('button', { type: 'button', className }, text)
  button.onclick = async () => {
    button.disabled = true
    try {
      await work()
    } catch (error) {
      console.error(error)
      onError(error)
    }
    button.disabled = false
  }
  return button
}

export function progressBar(className = 'bar') {
  const fill = h('div')
  const element = h('div', { className, role: 'progressbar' }, fill)
  return {
    element,
    set(percent: number, label: string) {
      fill.style.width = `${percent}%`
      element.setAttribute('aria-valuenow', String(Math.round(percent)))
      element.setAttribute('aria-label', label)
    },
  }
}

export function message(tone: Tone, title: string, text: string, ...more: Child[]): Screen {
  return { tone, title, element: h('main', {}, h('h1', {}, title), h('p', { className: 'lead' }, text), ...more) }
}
