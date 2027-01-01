import { createHash } from 'node:crypto'
import { join } from 'node:path'

type Row = Record<string, any>

/** What the setup token must be allowed to do: how it is called in Cloudflare's dashboard, and its key in a link that fills in the form. */
export const PERMISSIONS = [
  { name: 'Account, Workers Scripts, Edit', key: 'workers_scripts', type: 'edit' },
  { name: 'Account, Workers R2 Storage, Edit', key: 'workers_r2', type: 'edit' },
  { name: 'Account, Access: Apps and Policies, Edit', key: 'access', type: 'edit' },
  { name: 'Account, Access: Organizations, Identity Providers, and Groups, Edit', key: 'access_acct', type: 'edit' },
  { name: 'Account, Account API Tokens, Edit', key: 'account_api_tokens', type: 'edit' },
  { name: 'Zone, Zone, Read', key: 'zone', type: 'read' },
  { name: 'Zone, DNS, Read', key: 'dns', type: 'read' },
  { name: 'Zone, Workers Routes, Edit', key: 'workers_routes', type: 'edit' },
  // The link has no key for this one, so it has to be added by hand.
  { name: 'Account, Realtime, Edit', key: null, type: 'edit' },
]
export const TOKEN_LINK = `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=${encodeURIComponent(
  JSON.stringify(PERMISSIONS.filter((p) => p.key).map(({ key, type }) => ({ key, type }))),
)}&name=double-ender%20setup`

class CloudflareError extends Error {
  readonly status: number
  readonly codes: number[]
  constructor(status: number, codes: number[], message: string) {
    super(message)
    this.status = status
    this.codes = codes
  }
}

export class Cloudflare {
  readonly #token: string
  readonly #base: string

  constructor(token: string, base = 'https://api.cloudflare.com/client/v4') {
    this.#token = token
    this.#base = base
  }

  async request<T = Row>(method: string, path: string, body?: object): Promise<T> {
    const response = await fetch(this.#base + path, {
      method,
      headers: { Authorization: `Bearer ${this.#token}`, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    })
    const answer: Row = await response.json().catch(() => ({}))
    if (response.ok && answer.success !== false) return answer.result ?? answer.data
    const errors: { code: number; message: string }[] = answer.errors ?? []
    const said = errors.map((e) => `${e.message} (${e.code})`).join(', ') || answer.error?.message || response.statusText
    throw new CloudflareError(response.status, errors.map((e) => e.code), `Cloudflare said no to ${method} ${path}: ${response.status} ${said}`)
  }
}

export interface Wanted {
  /** Where the recorder will live, such as record.example.com. */
  domain: string
  /** The only address that can sign in as the host. */
  email: string
  /** The Worker's name, and the start of the buckets' names. */
  name: string
  /** There is a key for downloading takes already. */
  hasTakesKey?: boolean
}
export interface Prepared {
  account: string
  secrets: Record<string, string>
  /** Settings for tools/fetch-take, or null when there is a key already. */
  takes: Record<string, string> | null
  /** What the person should know. */
  notes: string[]
  /** Takes back the keys that were made, for when the deploy fails. */
  undo(): Promise<void>
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const KEYS = ['REALTIME_API_TOKEN', 'BACKUP_ACCESS_KEY_ID', 'BACKUP_SECRET_ACCESS_KEY']
const NO_ZERO_TRUST = 'Set up Zero Trust for your account first, at https://one.dash.cloudflare.com. Its free plan is enough, though Cloudflare may ask for a payment method. Then run this again.'
const RULE = {
  id: 'delete-after-90-days',
  enabled: true,
  conditions: { prefix: '' },
  deleteObjectsTransition: { condition: { type: 'Age', maxAge: 90 * 86400 } },
}

/** Makes everything that the Worker needs, and reuses what is there. It looks at everything first, so most problems stop it before it makes anything. */
export async function prepare(api: Cloudflare, { domain, email, name, hasTakesKey = false }: Wanted): Promise<Prepared> {
  const notes: string[] = []
  /** Turns a refusal into what to do about it. */
  const need = async <T>(permission: string, request: Promise<T>): Promise<T> => {
    try {
      return await request
    } catch (error) {
      if (!(error instanceof CloudflareError)) throw error
      if (error.message.includes('access.api.error.not_enabled')) throw new Error(NO_ZERO_TRUST)
      if (error.codes.includes(10042)) throw new Error('Turn on R2 for your account first, at https://dash.cloudflare.com/?to=/:account/r2. Then run this again.')
      if ([401, 403].includes(error.status)) throw new Error(`The token isn’t allowed to do this. Check its permission “${permission}”.\n${error.message}`)
      throw error
    }
  }
  const orNull = async <T>(request: Promise<T>): Promise<T | null> => {
    try {
      return await request
    } catch (error) {
      if (error instanceof CloudflareError && error.status === 404) return null
      throw error
    }
  }

  // Looking.
  const zone = await findZone(api, domain, need)
  const account: string = zone.account.id
  const base = `/accounts/${account}`
  const [attached] = await need('Workers Scripts', api.request<Row[]>('GET', `${base}/workers/domains?hostname=${domain}`))
  if (attached && attached.service !== name) throw new Error(`${domain} belongs to another Worker, ${attached.service}. Pick another address.`)
  if (!attached) {
    const records = await need('Zone, DNS, Read', api.request<Row[]>('GET', `/zones/${zone.id}/dns_records?name=${domain}`))
    if (records.length) throw new Error(`${domain} is already in use: it has a DNS record. Pick another address, or delete the record.`)
  }
  const buckets = [`${name}-recordings`, `${name}-backups`] as const
  const found = []
  for (const bucket of buckets) found.push(await need('Workers R2 Storage', orNull(api.request('GET', `${base}/r2/buckets/${bucket}`))))
  const realtime = `${base}/realtime/kit`
  const oldApp = (await need('Realtime', api.request<Row[]>('GET', `${realtime}/apps?per_page=100`))).find((a) => a.name === name)
  const organization = 'Access: Organizations, Identity Providers, and Groups'
  const team = await need(organization, orNull(api.request('GET', `${base}/access/organizations`)))
  if (!team?.auth_domain) throw new Error(NO_ZERO_TRUST)
  const signIns = await need('Access: Apps and Policies', api.request<Row[]>('GET', `${base}/access/apps?per_page=1000`))
  const hostPages = `${domain}/host`
  const oldSignIn = signIns.find((a) => a.domain === hostPages)
  const tooWide = signIns.find((a) => [a.domain, ...(a.self_hosted_domains ?? [])].some((d) => covers(d, domain)))
  if (tooWide) throw new Error(`The Access application “${tooWide.name}” covers all of ${domain}, so guests couldn’t open their links. Pick another address, or change that application.`)
  const providers = await need(organization, api.request<Row[]>('GET', `${base}/access/identity_providers`))
  const script = `${base}/workers/scripts/${name}`
  const oldSecrets = await need('Workers Scripts', orNull(api.request<Row[]>('GET', `${script}/secrets`)))
  if (oldSecrets) {
    const { bindings = [] } = await need('Workers Scripts', api.request('GET', `${script}/settings`))
    if (!['SESSIONS', 'LIBRARY'].every((n) => bindings.some((b: Row) => b.name === n)))
      throw new Error(`You already have a Worker called ${name}, and it isn’t double-ender. Pick another name with --name.`)
  }
  const secretNames = (oldSecrets ?? []).map((s) => s.name)
  const groups = await need('Account API Tokens', api.request<Row[]>('GET', `${base}/tokens/permission_groups`))
  const group = (...names: string[]) => {
    const match = names.map((n) => groups.find((g) => g.name === n)).find(Boolean)
    if (!match) throw new Error(`Cloudflare has no permission called ${names[0]} any more. Please report this.`)
    return match.id as string
  }
  const canCall = group('Realtime Write', 'Cloudflare Realtime Edit', 'Realtime Admin', 'Realtime')
  const canWrite = group('Workers R2 Storage Bucket Item Write')
  const canRead = group('Workers R2 Storage Bucket Item Read')

  // Making.
  for (const [i, bucket] of buckets.entries()) {
    if (!found[i]) {
      await api.request('POST', `${base}/r2/buckets`, { name: bucket })
      try {
        await api.request('PUT', `${base}/r2/buckets/${bucket}/lifecycle`, { rules: [RULE] })
      } catch (error) {
        // The next run would take it for a bucket of the person's own.
        await api.request('DELETE', `${base}/r2/buckets/${bucket}`)
        throw error
      }
      continue
    }
    const { rules = [] } = await api.request('GET', `${base}/r2/buckets/${bucket}/lifecycle`)
    // Deleting files that were there before is not for a script to decide.
    if (!rules.some((rule: Row) => rule.deleteObjectsTransition))
      notes.push(`The bucket ${bucket} was there already, and it keeps its files forever. To delete them after 90 days:\n  npx wrangler r2 bucket lifecycle add ${bucket} delete-after-90-days --expire-days 90`)
  }
  const newApp = oldApp ? null : await api.request('POST', `${realtime}/apps`, { name })
  const app: Row = oldApp ?? newApp!.app ?? newApp
  const presets = await api.request<Row[]>('GET', `${realtime}/${app.id}/presets?per_page=100`)
  if (!presets.some((p) => p.name === PRESET.name)) await api.request('POST', `${realtime}/${app.id}/presets`, PRESET)
  const emailCode = providers.find((p) => p.type === 'onetimepin') ?? await need(organization, api.request<Row>('POST', `${base}/access/identity_providers`, { name: 'One-time PIN', type: 'onetimepin', config: {} }))
  if (oldSignIn && !JSON.stringify(oldSignIn.policies ?? []).toLowerCase().includes(JSON.stringify(email.toLowerCase())))
    notes.push(`There is a sign-in for ${hostPages} already, and ${email} may not be on it. Change it under Zero Trust, Access controls, Applications.`)
  const signIn = oldSignIn ?? await api.request<Row>('POST', `${base}/access/apps`, {
    type: 'self_hosted',
    name,
    domain: hostPages,
    session_duration: '720h',
    app_launcher_visible: false,
    allowed_idps: [emailCode.id],
    policies: [{ name: 'Host', decision: 'allow', include: [{ email: { email } }] }],
  })

  // Keys come last, because Cloudflare shows each of them only once.
  const secrets: Record<string, string> = {
    ACCESS_TEAM: `https://${team.auth_domain}`,
    ACCESS_AUD: signIn.aud,
    CF_ACCOUNT_ID: account,
    REALTIME_APP_ID: app.id,
  }
  const made: string[] = []
  const undo = async () => {
    for (const id of made.splice(0)) await api.request('DELETE', `${base}/tokens/${id}`)
    // A deploy can fail after the Worker got its secrets. Left there, they would keep the next run from making new keys.
    for (const secret of KEYS) if (secrets[secret]) await orNull(api.request('DELETE', `${script}/secrets/${secret}`))
  }
  const key = async (use: string, resource: string, permission: string) => {
    const token = await api.request('POST', `${base}/tokens`, {
      name: `${name} ${use}`,
      policies: [{ effect: 'allow', resources: { [resource]: '*' }, permission_groups: [{ id: permission }] }],
    })
    made.push(token.id)
    return token as { id: string; value: string }
  }
  const inBucket = (bucket: string) => `com.cloudflare.edge.r2.bucket.${account}_default_${bucket}`
  let takes: Prepared['takes'] = null
  try {
    if (!secretNames.includes('REALTIME_API_TOKEN')) secrets.REALTIME_API_TOKEN = (await key('calls', `com.cloudflare.api.account.${account}`, canCall)).value
    if (!secretNames.includes('BACKUP_ACCESS_KEY_ID') || !secretNames.includes('BACKUP_SECRET_ACCESS_KEY')) {
      const token = await key('call backups', inBucket(buckets[1]), canWrite)
      // This is how R2 turns a token into S3 keys.
      Object.assign(secrets, { BACKUP_ACCESS_KEY_ID: token.id, BACKUP_SECRET_ACCESS_KEY: sha256(token.value) })
    }
    if (!hasTakesKey) {
      const token = await key('downloads', inBucket(buckets[0]), canRead)
      takes = {
        R2_ENDPOINT: `https://${account}.r2.cloudflarestorage.com`,
        R2_BUCKET: buckets[0],
        R2_ACCESS_KEY_ID: token.id,
        R2_SECRET_ACCESS_KEY: sha256(token.value),
      }
    }
  } catch (error) {
    await undo()
    throw error
  }
  return { account, secrets, takes, notes, undo }
}

async function findZone(api: Cloudflare, domain: string, need: <T>(permission: string, request: Promise<T>) => Promise<T>): Promise<Row> {
  const parts = domain.split('.')
  for (let i = 0; i < parts.length - 1; i++) {
    const [zone] = await need('Zone, Zone, Read', api.request<Row[]>('GET', `/zones?name=${parts.slice(i).join('.')}`))
    if (zone) return zone
  }
  throw new Error(`No domain on your Cloudflare account matches ${domain}. Add the domain to Cloudflare first, and let the token use it.`)
}

/** Whether an Access application's address takes in the whole domain, guests' pages too. */
function covers(address: string | undefined, domain: string): boolean {
  const [host = '', path = ''] = (address ?? '').split(/\/(.*)/)
  if (path && path !== '*') return false
  return host === domain || (host.startsWith('*.') && domain.endsWith(host.slice(1)))
}

/** The project's own settings, with the names and the address of this install. */
export function deployConfig(project: string, { account, domain, name }: { account: string; domain: string; name: string }): Row {
  const config = JSON.parse(project.replace(/^\s*\/\/.*$/gm, '')) as Row
  return {
    ...config,
    name,
    account_id: account,
    // Access guards only the domain, so there must be no other way in.
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: domain, custom_domain: true }],
    vars: { ...config.vars, BACKUP_BUCKET: `${name}-backups` },
    r2_buckets: config.r2_buckets.map((b: Row) => ({ ...b, bucket_name: b.bucket_name.replace(/^double-ender/, name) })),
  }
}

/** The prompt for the person's podcast editor agent, with this install's details. */
export function editorPrompt(template: string, { name, folder, takes }: { name: string; folder: string; takes: string }): string {
  let prompt = template.slice(template.indexOf('\n---\n') + 5).trimStart()
  for (const [start, value] of [
    ['- double-ender code: ', folder],
    ['- Recordings bucket (Cloudflare R2, read-only): ', `${name}-recordings`],
    ['- Backup bucket (read-only): ', `${name}-backups. The key below can’t read it. Ask me if you need it.`],
    ['- Credentials: ', `${join(folder, takes)}, for \`node --env-file\`. Don’t print it.`],
  ] as const) {
    const from = prompt.indexOf(start)
    if (from < 0) throw new Error(`The editor prompt has no line “${start}”.`)
    prompt = prompt.slice(0, from) + start + value + prompt.slice(prompt.indexOf('\n', from))
  }
  return prompt
}

/** Sends and gets sound and picture, and can do nothing else. Simulcast keeps the call from competing with the uploads. */
const PRESET = {
  name: 'speaker',
  config: {
    view_type: 'GROUP_CALL',
    media: {
      audio: { enable_stereo: false, enable_high_bitrate: true },
      video: { quality: 'hd', frame_rate: 30, simulcast: true },
      screenshare: { quality: 'hd', frame_rate: 5 },
    },
    max_video_streams: { mobile: 4, desktop: 8 },
    max_screenshare_count: 0,
  },
  permissions: {
    accept_waiting_requests: false,
    can_accept_production_requests: false,
    can_change_participant_permissions: false,
    can_edit_display_name: false,
    can_livestream: false,
    can_record: false,
    can_spotlight: false,
    disable_participant_audio: false,
    disable_participant_screensharing: false,
    disable_participant_video: false,
    hidden_participant: false,
    kick_participant: false,
    pin_participant: false,
    recorder_type: 'NONE',
    show_participant_list: true,
    waiting_room_type: 'SKIP',
    plugins: { can_close: false, can_start: false, can_edit_config: false, config: {} },
    connected_meetings: { can_alter_connected_meetings: false, can_switch_connected_meetings: false, can_switch_to_parent_meeting: false },
    polls: { can_create: false, can_vote: false, can_view: false },
    media: { video: { can_produce: 'ALLOWED' }, audio: { can_produce: 'ALLOWED' }, screenshare: { can_produce: 'NOT_ALLOWED' } },
    chat: {
      public: { can_send: false, text: false, files: false },
      private: { can_send: false, can_receive: false, text: false, files: false },
    },
  },
  // Needed by the API. double-ender draws its own screens.
  ui: {
    design_tokens: {
      border_radius: 'rounded',
      border_width: 'thin',
      spacing_base: 4,
      theme: 'dark',
      colors: {
        brand: { 300: '#844d1c', 400: '#9d5b22', 500: '#b56927', 600: '#d37c30', 700: '#d9904f' },
        background: { 600: '#222222', 700: '#1f1f1f', 800: '#1b1b1b', 900: '#181818', 1000: '#141414' },
        danger: '#ff2d2d',
        success: '#62a504',
        text: '#eeeeee',
        text_on_brand: '#eeeeee',
        video_bg: '#191919',
        warning: '#ffcd07',
      },
    },
  },
}
