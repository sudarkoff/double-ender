import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { Cloudflare, deployConfig, PERMISSIONS, prepare, TOKEN_LINK } from './cloudflare.ts'

const HELP = `Puts double-ender on your own Cloudflare account.

  npm run setup                 Asks for what it needs, makes it and deploys
  npm run deploy                Deploys a newer version, after "git pull" and "npm install"

Options for setup, for running it without questions:
  --domain record.example.com   The address, on a domain that you have on Cloudflare
  --email you@example.com       The only address that can sign in as the host
  --name double-ender           Another name makes a separate install
  CLOUDFLARE_API_TOKEN          The setup token, in the environment

Running setup again is safe: it reuses what is there.`

const CONFIG = 'wrangler.deploy.json'
const TAKES = '.env.takes'
const SECRETS = '.env.setup-secrets.json'

function fail(message: string): never {
  console.error(`\n${message}`)
  process.exit(1)
}

/** Runs one of the project's own commands. */
function run(command: string, args: string[], env: Record<string, string> = {}): boolean {
  return spawnSync(command, args, { stdio: 'inherit', env: { ...process.env, ...env } }).status === 0
}
const build = () => run('npm', ['run', 'build', '--', '--logLevel', 'warn'])
const deploy = (args: string[] = [], env = {}) => run('npx', ['wrangler', 'deploy', '--config', CONFIG, ...args], env)
const writeConfig = (install: { account: string; domain: string; name: string }) =>
  writeFileSync(CONFIG, JSON.stringify(deployConfig(readFileSync('wrangler.jsonc', 'utf8'), install), null, 2) + '\n')

async function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) fail('Some settings are missing, and there is nobody to ask. See npm run setup -- --help.')
  let muted = false
  const output = new Writable({
    write(text, _, done) {
      if (!muted) process.stdout.write(text)
      done()
    },
  })
  const lines = createInterface({ input: process.stdin, output, terminal: true })
  const answer = lines.question(question)
  muted = hidden
  const text = (await answer).trim()
  lines.close()
  if (hidden) console.log()
  return text
}

/** Waits for the new address to work. A new domain's certificate can take minutes. */
async function isUp(domain: string): Promise<boolean> {
  for (const end = Date.now() + 3 * 60_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 5000))) {
    try {
      const guest = await fetch(`https://${domain}/guest/x`, { redirect: 'manual' })
      const host = await fetch(`https://${domain}/host`, { redirect: 'manual' })
      if (guest.status === 200 && host.headers.get('location')?.includes('.cloudflareaccess.com/')) return true
    } catch {
      // Not there yet.
    }
  }
  return false
}

async function update() {
  if (!existsSync(CONFIG)) fail('Run npm run setup first.')
  const { account_id: account, name, routes } = JSON.parse(readFileSync(CONFIG, 'utf8'))
  writeConfig({ account, name, domain: routes[0].pattern })
  if (!build() || !deploy()) fail('The deploy failed. The version that was running still is.')
}

async function setup(options: { domain?: string; email?: string; name: string }) {
  const domain = (options.domain ?? (await ask('Address for your recorder, such as record.example.com: '))).toLowerCase()
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,}$/.test(domain)) fail(`“${domain}” isn’t an address like record.example.com.`)
  const email = options.email ?? (await ask('Email address that you will sign in with: '))
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(`“${email}” isn’t an email address.`)
  if (!/^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/.test(options.name)) fail('The name can have small letters, digits and dashes.')
  let token = process.env.CLOUDFLARE_API_TOKEN
  if (!token) {
    console.log(`
Now make a token that lets this script set things up. This page has most of it filled in:

${TOKEN_LINK}

Add one permission by hand: ${PERMISSIONS.filter((p) => !p.key).map((p) => p.name).join('; ')}.
Let it use your domain, and have it expire tomorrow. You won’t need it again.
`)
    token = await ask('Paste the token here (it stays hidden): ', true)
  }

  if (!build()) fail('The build failed, and nothing was made on Cloudflare.')
  console.log('Setting up your Cloudflare account...')
  const ready = await prepare(new Cloudflare(token), { domain, email, name: options.name, hasTakesKey: existsSync(TAKES) })
  writeConfig({ account: ready.account, domain, name: options.name })
  let isDeployed = false
  try {
    writeFileSync(SECRETS, JSON.stringify(ready.secrets), { mode: 0o600 })
    isDeployed = deploy(['--secrets-file', SECRETS], { CLOUDFLARE_API_TOKEN: token })
  } finally {
    rmSync(SECRETS, { force: true })
    if (!isDeployed) await ready.undo()
  }
  if (!isDeployed) fail('The deploy failed. Fix what it says above and run this again. It reuses what it made so far.')
  if (ready.takes)
    writeFileSync(TAKES, Object.entries(ready.takes).map(([name, value]) => `${name}=${value}\n`).join(''), { mode: 0o600 })

  console.log('Waiting for the address to work...')
  const works = await isUp(domain)
  for (const note of ready.notes) console.log(`\n${note}`)
  console.log(`
${works ? 'Ready' : 'Deployed, but the address doesn’t work yet. Give it a few minutes, then open'}: https://${domain}/host
Cloudflare emails you a code to sign in.

Your agent can download the recordings with the key in ${TAKES}. That key can only read them:
  node --env-file=${TAKES} tools/fetch-take

Now delete the setup token: https://dash.cloudflare.com/?to=/:account/api-tokens`)
}

try {
  const { values } = parseArgs({
    options: {
      domain: { type: 'string' },
      email: { type: 'string' },
      name: { type: 'string', default: 'double-ender' },
      update: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) console.log(HELP)
  else await (values.update ? update() : setup(values))
} catch (error) {
  fail((error as Error).message)
}
