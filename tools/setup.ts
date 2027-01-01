import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { Cloudflare, deployConfig, editorPrompt, PERMISSIONS, prepare, TOKEN_LINK } from './cloudflare.ts'

const HELP = `Puts double-ender on your own Cloudflare account.

  npm run setup                 Asks for what it needs, makes it and deploys
  npm run deploy                Deploys a newer version, after "git pull" and "npm install"

Options for setup, for running it without questions:
  --domain record.example.com   The address, on a domain that you have on Cloudflare
  --email you@example.com       The only address that can sign in as the host
  --name double-ender           Another name makes a separate install. Give it to deploy too
  CLOUDFLARE_API_TOKEN          The setup token, in the environment

Running setup again is safe: it reuses what is there.`

const DEFAULT_NAME = 'double-ender'
/** Each install has its own files. */
const filesOf = (name: string) => {
  const suffix = name === DEFAULT_NAME ? '' : `-${name}`
  return { config: `wrangler.deploy${suffix}.json`, takes: `.env.takes${suffix}`, prompt: `editor-prompt${suffix}.md` }
}
const SECRETS = '.env.setup-secrets.json'

function fail(message: string): never {
  console.error(`\n${message}`)
  process.exit(1)
}

/** Runs a tool of this project, and tells whether it worked. Node runs it directly, because Windows can't start npm's commands from here. */
const run = (script: string, args: string[], env: Record<string, string> = {}) =>
  new Promise<boolean>((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit', env: { ...process.env, ...env } })
    child.once('error', reject)
    child.once('close', (code) => resolve(code === 0))
  })
const build = () => run('node_modules/vite/bin/vite.js', ['build', '--logLevel', 'warn'])
const deploy = (config: string, args: string[] = [], env = {}) => run('node_modules/wrangler/bin/wrangler.js', ['deploy', '--config', config, ...args], env)
const writeConfig = (install: { account: string; domain: string; name: string }) =>
  writeFileSync(filesOf(install.name).config, JSON.stringify(deployConfig(readFileSync('wrangler.jsonc', 'utf8'), install), null, 2) + '\n')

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

async function update(name: string) {
  const { config } = filesOf(name)
  if (!existsSync(config)) fail(`There is no install called ${name} in this folder. Run npm run setup first.`)
  const { account_id: account, routes } = JSON.parse(readFileSync(config, 'utf8'))
  writeConfig({ account, name, domain: routes[0].pattern })
  if (!(await build()) || !(await deploy(config))) fail('The deploy failed. The version that was running still is.')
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

  if (!(await build())) fail('The build failed, and nothing was made on Cloudflare.')
  console.log('Setting up your Cloudflare account...')
  const { config, takes, prompt } = filesOf(options.name)
  // Ctrl+C reaches wrangler too. This program stays to take back the new keys.
  let isStopped = false
  const stop = () => void (isStopped = true)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, stop)
  const ready = await prepare(new Cloudflare(token), { domain, email, name: options.name, hasTakesKey: existsSync(takes) })
  let isDeployed = false
  try {
    writeConfig({ account: ready.account, domain, name: options.name })
    writeFileSync(SECRETS, JSON.stringify(ready.secrets), { mode: 0o600 })
    isDeployed = !isStopped && (await deploy(config, ['--secrets-file', SECRETS], { CLOUDFLARE_API_TOKEN: token }))
  } finally {
    rmSync(SECRETS, { force: true })
    if (!isDeployed) await ready.undo()
  }
  if (!isDeployed) fail(isStopped ? 'Stopped. Run this again to finish. It reuses what it made so far.' : 'The deploy failed. Fix what it says above and run this again. It reuses what it made so far.')
  if (ready.takes)
    writeFileSync(takes, Object.entries(ready.takes).map(([name, value]) => `${name}=${value}\n`).join(''), { mode: 0o600 })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.off(signal, stop)
  // The person fills in the rest, so a second run leaves it alone.
  if (!existsSync(prompt)) writeFileSync(prompt, editorPrompt(readFileSync('docs/editor-agent-prompt.md', 'utf8'), { name: options.name, folder: process.cwd(), takes }))

  console.log('Waiting for the address to work...')
  const works = await isUp(domain)
  for (const note of ready.notes) console.log(`\n${note}`)
  console.log(`
${works ? 'Ready' : 'Deployed, but the address doesn’t work yet. Give it a few minutes, then open'}: https://${domain}/host
Cloudflare emails you a code to sign in.

Your agent can download the recordings with the key in ${takes}. That key can only read them:
  node --env-file=${takes} tools/fetch-take
To make your agent your podcast editor, fill in the rest of ${prompt} and give it to your agent.

Now delete the setup token: https://dash.cloudflare.com/?to=/:account/api-tokens`)
}

try {
  const { values } = parseArgs({
    options: {
      domain: { type: 'string' },
      email: { type: 'string' },
      name: { type: 'string', default: DEFAULT_NAME },
      update: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) console.log(HELP)
  else await (values.update ? update(values.name) : setup(values))
} catch (error) {
  fail((error as Error).message)
}
