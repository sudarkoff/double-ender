import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, expect, test } from 'vitest'
import { Cloudflare, deployConfig, editorPrompt, prepare } from '../../tools/cloudflare.ts'
import { startCloudflare } from './cloudflare.ts'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const WANTED = { domain: 'record.example.com', email: 'me@example.com', name: 'double-ender' }

let fake: Awaited<ReturnType<typeof startCloudflare>>
afterEach(() => fake.close())
async function setUp(over: Parameters<typeof startCloudflare>[0] = {}, wanted = WANTED) {
  fake = await startCloudflare(over)
  return prepare(new Cloudflare('setup-token', fake.url), wanted)
}

test('an empty account gets everything that a call needs', async () => {
  const { account, secrets, takes, notes } = await setUp()
  const { state } = fake
  expect(account).toBe('acc')
  for (const bucket of ['double-ender-recordings', 'double-ender-backups'])
    expect(state.buckets[bucket]).toEqual([
      { id: 'delete-after-90-days', enabled: true, conditions: { prefix: '' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: 90 * 86400 } } },
    ])
  expect(state.apps).toMatchObject([{ name: 'double-ender' }])
  expect(state.presets).toMatchObject([{ name: 'speaker', config: { media: { video: { simulcast: true } } } }])
  expect(state.providers).toMatchObject([{ type: 'onetimepin' }])
  expect(secrets).toEqual({
    ACCESS_TEAM: 'https://team.cloudflareaccess.com',
    ACCESS_AUD: 'audience',
    CF_ACCOUNT_ID: 'acc',
    REALTIME_APP_ID: 'app-1',
    REALTIME_API_TOKEN: 'value-1',
    BACKUP_ACCESS_KEY_ID: 'token-2',
    BACKUP_SECRET_ACCESS_KEY: sha256('value-2'),
  })
  expect(takes).toEqual({
    R2_ENDPOINT: 'https://acc.r2.cloudflarestorage.com',
    R2_BUCKET: 'double-ender-recordings',
    R2_ACCESS_KEY_ID: 'token-3',
    R2_SECRET_ACCESS_KEY: sha256('value-3'),
  })
  expect(notes).toEqual([])
})

test('only the host’s email address can sign in, and only the host’s pages ask for it', async () => {
  await setUp()
  expect(fake.state.accessApps).toMatchObject([
    { type: 'self_hosted', domain: 'record.example.com/host', allowed_idps: ['otp'], policies: [{ decision: 'allow', include: [{ email: { email: 'me@example.com' } }] }] },
  ])
})

test('each key can do one thing', async () => {
  await setUp()
  expect(fake.state.tokens.map((t) => t.policies)).toEqual([
    [{ effect: 'allow', resources: { 'com.cloudflare.api.account.acc': '*' }, permission_groups: [{ id: 'id of Realtime Write' }] }],
    [{ effect: 'allow', resources: { 'com.cloudflare.edge.r2.bucket.acc_default_double-ender-backups': '*' }, permission_groups: [{ id: 'id of Workers R2 Storage Bucket Item Write' }] }],
    [{ effect: 'allow', resources: { 'com.cloudflare.edge.r2.bucket.acc_default_double-ender-recordings': '*' }, permission_groups: [{ id: 'id of Workers R2 Storage Bucket Item Read' }] }],
  ])
})

test('a second run makes nothing new and no new keys', async () => {
  await setUp()
  const { state } = fake
  state.secrets = ['REALTIME_API_TOKEN', 'BACKUP_ACCESS_KEY_ID', 'BACKUP_SECRET_ACCESS_KEY']
  fake.requests.length = 0
  const { secrets, takes } = await prepare(new Cloudflare('setup-token', fake.url), { ...WANTED, hasTakesKey: true })
  expect(fake.requests).toEqual([])
  expect(Object.keys(secrets)).toEqual(['ACCESS_TEAM', 'ACCESS_AUD', 'CF_ACCOUNT_ID', 'REALTIME_APP_ID'])
  expect(takes).toBeNull()
})

test('a bucket that was there already keeps its files, and the person is told', async () => {
  const { notes } = await setUp({ buckets: { 'double-ender-recordings': [] } })
  expect(fake.state.buckets['double-ender-recordings']).toEqual([])
  expect(notes).toEqual([expect.stringContaining('double-ender-recordings')])
})

test('another name gives a separate install', async () => {
  const { notes } = await setUp({}, { ...WANTED, name: 'try-out' })
  expect(Object.keys(fake.state.buckets)).toEqual(['try-out-recordings', 'try-out-backups'])
  expect(fake.state.apps).toMatchObject([{ name: 'try-out' }])
  expect(notes).toEqual([])
})

test.each([
  ['an address that isn’t on Cloudflare', {}, { ...WANTED, domain: 'record.elsewhere.org' }, 'record.elsewhere.org'],
  ['an address that another Worker uses', { domains: [{ hostname: 'record.example.com', service: 'blog' }] }, WANTED, 'blog'],
  ['an address that is in use elsewhere', { dns: [{ name: 'record.example.com', type: 'A' }] }, WANTED, 'already in use'],
  ['a missing permission', { fail: { 'GET /access/apps': { code: 10000, message: 'Authentication error' } } }, WANTED, 'Access: Apps and Policies'],
  ['R2 that isn’t turned on', { fail: { 'GET /r2/buckets/double-ender-recordings': { code: 10042, message: 'Please enable R2' } } }, WANTED, 'Turn on R2'],
  ['an account without Zero Trust', { organization: null }, WANTED, 'Set up Zero Trust'],
  ['another Worker with that name', { secrets: [], bindings: ['DB'] }, WANTED, 'already have a Worker called double-ender'],
  ['a sign-in that would also lock out guests', { accessApps: [{ name: 'All', domain: '*.example.com' }] }, WANTED, 'guests'],
])('%s stops it before anything is made', async (_, over, wanted, message) => {
  await expect(setUp(over, wanted)).rejects.toThrow(message)
  expect(fake.requests).toEqual([])
})

test('keys from a run that failed are taken back', async () => {
  const { undo } = await setUp()
  await undo()
  expect(fake.state.tokens).toEqual([])
})

test('keys that reached the Worker before its deploy failed are taken back too, so the next run makes new ones', async () => {
  const { secrets, undo } = await setUp()
  fake.state.secrets = Object.keys(secrets)
  await undo()
  const again = await prepare(new Cloudflare('setup-token', fake.url), WANTED)
  expect(Object.keys(again.secrets)).toEqual(Object.keys(secrets))
})

test('a bucket that couldn’t get its 90-day rule isn’t left behind', async () => {
  await expect(setUp({ fail: { 'PUT /r2/buckets/double-ender-recordings/lifecycle': { code: 1, message: 'down' } } })).rejects.toThrow('down')
  expect(fake.state.buckets).toEqual({})
})

test('a failure halfway takes back its own keys', async () => {
  const over = { fail: {} as Record<string, { code: number; message: string }> }
  fake = await startCloudflare(over)
  const api = new Cloudflare('setup-token', fake.url)
  const request = api.request.bind(api)
  let made = 0
  api.request = ((method: string, path: string, body?: object) => {
    if (method === 'POST' && path.endsWith('/tokens') && ++made === 2) throw new Error('down')
    return request(method, path, body)
  }) as typeof api.request
  await expect(prepare(api, WANTED)).rejects.toThrow('down')
  expect(fake.state.tokens).toEqual([])
})

test('the editor’s prompt is filled in with what setup knows, and leaves the rest to the person', () => {
  const prompt = editorPrompt(readFileSync('docs/editor-agent-prompt.md', 'utf8'), { name: 'try-out', folder: '/code/double-ender', takes: '.env.takes-try-out' })
  expect(prompt).toMatch(/^You are the editor of my podcast, \[podcast name\]/)
  expect(prompt).toContain('- double-ender code: /code/double-ender\n')
  expect(prompt).toContain('- Recordings bucket (Cloudflare R2, read-only): try-out-recordings\n')
  expect(prompt).toContain('- Backup bucket (read-only): try-out-backups. The key below can’t read it. Ask me if you need it.\n')
  expect(prompt).toContain('- Credentials: /code/double-ender/.env.takes-try-out, for `node --env-file`. Don’t print it.\n')
  expect(prompt).toContain('- Working folder: [')
})

test('the deploy uses the project’s own settings with the new names', () => {
  const project = `{
  "name": "double-ender",
  // A comment.
  "r2_buckets": [{ "binding": "BUCKET", "bucket_name": "double-ender-recordings" }, { "binding": "BACKUPS", "bucket_name": "double-ender-backups" }],
  "migrations": [{ "tag": "v1" }]
}`
  expect(deployConfig(project, { account: 'acc', domain: 'record.example.com', name: 'try-out' })).toEqual({
    name: 'try-out',
    account_id: 'acc',
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: 'record.example.com', custom_domain: true }],
    vars: { BACKUP_BUCKET: 'try-out-backups' },
    r2_buckets: [{ binding: 'BUCKET', bucket_name: 'try-out-recordings' }, { binding: 'BACKUPS', bucket_name: 'try-out-backups' }],
    migrations: [{ tag: 'v1' }],
  })
})
