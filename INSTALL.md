# Set up double-ender on Cloudflare

These are instructions for an AI agent that can run commands on the person's computer. People: read [the README](README.md) first.

---

You are setting up a call recorder for the person you work with. When you're done, they have their own recorder at their own address, a way for you to download the recordings, and, if they want it, you as their podcast editor. Everything runs in their own Cloudflare account.

Work through the steps in order. Tell them in a few words what each step did, and keep your questions short.

## Rules

- **Ask before anything that costs money, changes DNS or goes public.** Say exactly what will happen, and wait for a yes to that step. A yes to one step isn't a yes to the next.
- **Never ask for a password, an API token or a card number, and don't accept one in the chat.** This setup needs a token. The person pastes it into their own terminal, where you can't see it. If they paste it to you by mistake, ask them to delete that token and make a new one.
- **Don't print the contents of `.env.takes`.** It holds the key to the recordings.
- **Don't replace or delete anything you didn't create here.** The setup script stops when a name or an address is taken. Pick another one then.
- If something fails twice, stop and show them the error.

## 1. Check the computer

- Node 22.18 or newer: `node --version`. If it's missing or older, ask them to install it from nodejs.org.
- Git: `git --version`.

## 2. Ask two questions

1. The address for the recorder, such as `record.example.com`. The domain has to be on Cloudflare already, and nothing else may use that address.
2. The email address they will sign in with. Nobody else can sign in as a host until they add more addresses, which [the README](README.md#set-it-up) explains. Guests don't sign in: each one gets a private link.

## 3. Get the code

Ask where to put it. They keep this folder, because updates and downloads run from it.

```bash
git clone https://github.com/sudarkoff/double-ender
cd double-ender
npm ci
```

## 4. Get the Cloudflare account ready

They do this in their browser, at dash.cloudflare.com. Ask about one at a time, and skip what they already have.

1. An account, with their domain on it.
2. **R2**, which stores the recordings, under **Storage & databases > R2**. Cloudflare asks for a payment method, even for the free amount.
3. **Zero Trust**, which does the sign-in, at one.dash.cloudflare.com. The free plan is enough. It may ask for a payment method too.

**What it costs.** Two one-hour episodes a month with one guest cost well under a dollar. Above the free amounts, Cloudflare bills by use, and there is no spending cap. Read [What it costs](README.md#what-it-costs), check the prices at its links, and tell them the main numbers.

## 5. Run the setup

Tell them what the setup makes:

- two private storage buckets, which delete their files after 90 days
- a call service
- a sign-in page for the host
- three narrow keys
- the recorder itself, **public at their address**, with a DNS record for it

Wait for their yes. Then ask them to **open their own terminal** and paste this, with their answers filled in:

```bash
cd <the folder from step 3>
npm run setup -- --domain record.example.com --email you@example.com
```

Don't run it yourself. It asks for the token, and it has to be typed where you can't see it.

Tell them what to expect:

1. It shows a link that opens a mostly filled-in form for a token. They add the **Realtime, Edit** permission, let the token use their domain, and have it expire tomorrow.
2. They create the token and paste it into the terminal. It stays hidden.
3. A minute or more later it says **Ready**.

If it stops with an error, ask them to copy the message to you. It says what to fix, and running it again is safe.

## 6. Check it

Run these yourself, with their address:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://record.example.com/guest/x
curl -s -o /dev/null -w "%{http_code} %{redirect_url}\n" https://record.example.com/host
node --env-file=.env.takes tools/fetch-take
```

- The first must say `200`. Guests get in without a sign-in.
- The second must say `302` and an address on `cloudflareaccess.com`. **If it says 200, stop: anyone could open the host's pages.** Tell them at once.
- The third must finish without an error. It lists nothing yet.

A new address can take a few minutes to work.

Then ask them to **delete the setup token** in Cloudflare, under **Manage account > Account API tokens**. It's called `double-ender setup`. The three other double-ender tokens have to stay.

## 7. Make a test recording

Ask them to open `https://record.example.com/host`, sign in with the code that Cloudflare emails them, and record themselves for a minute. They need Chrome, Edge, or Safari 26 or later on a Mac.

When the page says **Everything is here**, download it:

```bash
node --env-file=.env.takes tools/fetch-take
node --env-file=.env.takes tools/fetch-take <key from the list> --out <a new folder>
```

Every track should say `missing: none`. Ask them to play the files.

## 8. Offer to be their editor

This is optional. double-ender only records, and you can do the rest.

If they want that, read `editor-prompt.md`, which setup made in this folder. It's the brief for your job, with the folder, the buckets and the key filled in. Ask for the parts that are still in [brackets], and save the answers in that file. Then follow its section "Before the first episode".

It needs `ffmpeg` and plenty of disk space, about 6 GB for an hour with one guest and several times that while you work.

**Transcripts** come from Whisper, a speech model that runs on their computer, so nothing is uploaded. On a Mac with Apple silicon, install the copy that the shorts in step 9 use too, so that it's downloaded only once. Tell them that it's about 3.5 GB to download and 4.1 GB on disk, and get a yes:

```bash
bash skills/edit-short/scripts/setup.sh --transcribe-only
```

On another computer, ask before you install any other version of Whisper, and say how big it is.

## 9. Offer to make shorts

This is optional too. Vertical clips with captions, for YouTube Shorts, Reels and TikTok, come from [skills/edit-short](skills/edit-short/SKILL.md). Everything runs on their computer.

It works only on a Mac with Apple silicon, so don't offer it on another computer. Say what it takes before they decide:

- **With Whisper from step 8 already there:** the editing kit, which is under 0.1 GB, and `ffmpeg-full` from Homebrew.
- **Without it:** Whisper as well, about 3.5 GB to download.

If they want it now, read `skills/edit-short/SKILL.md` and follow "Before the first short". If not, tell them that they can ask for it later.

## 10. Offer to set up podcast hosting

This is optional too. Ask whether they want a place to publish the finished episodes. If they already have a podcast host, they don't need it.

[one-prompt-podcast](https://github.com/sudarkoff/one-prompt-podcast) is a companion project. It puts a podcast website and an RSS feed on the same Cloudflare account, and you publish the episodes. It hosts audio only, so the video of an episode has to go somewhere else, such as YouTube.

If they want it now, finish step 11 first. Then clone it into a folder of its own, next to this one, and follow its `INSTALL.md` from the start. Its rules apply there, and every yes has to be asked for again. If they don't have a finished episode or artwork yet, they can come back to it later.

## 11. Wrap up

Tell them:

- where their recorder is, and which folder to keep
- that recordings are deleted from Cloudflare after 90 days, so they need their own copies
- that [the guest invitation](docs/guest-invite.md) is ready to copy for their first guest
- how to update: `git pull`, `npm ci` and `npm run deploy`
- how to remove it: [Remove it](README.md#remove-it)
