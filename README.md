# double-ender

A call recorder for the browser. Everyone's audio and video is recorded on their own computer and uploaded while you talk. You get the raw files, ready for your own tools.

![The host's screen during a recording: the guest fills the window, with a timer and a Stop button below](docs/images/recording.png)

> **Status:** an early version. It records whole calls in Chrome and Safari, and has an automated test for every failure listed below. The setup is new, and nobody has run it on their own account yet.

## Why I'm building this

Many of us already pay for a powerful AI agent, one that can cut a video, clean up the sound, write a transcript and pull out clips. Apps like Descript and Riverside charge for those same jobs, and they are becoming redundant.

There is one job my agent can't do for me: be in the room when the conversation happens. Someone has to capture each person in studio quality, on their own machine, and make sure that nothing gets lost when the Wi-Fi drops or a browser crashes.

That's all double-ender does. It records the call reliably and hands over the files. My agent downloads them and takes care of the rest, and yours can too.

## Set it up

You need:

- An AI agent that can run commands on your computer, such as Claude Code
- [Node](https://nodejs.org) 22.18 or newer, and Git
- A Cloudflare account with a domain on it, and a payment method. Cloudflare asks for one before it turns on storage, even for the free amount

Then paste this:

```text
Set up double-ender for me, so I can record podcast calls. Clone
https://github.com/sudarkoff/double-ender, read its INSTALL.md, and
follow it one step at a time. Ask me before anything that costs money,
changes DNS or goes public, and never ask me for a password or a
token.
```

Your agent follows [INSTALL.md](INSTALL.md). It's short, so read it first. At the end, it offers to become your podcast editor, to make short clips, and to set up [podcast hosting](#companion-project-podcast-hosting).

**Without an agent,** turn on [R2](https://dash.cloudflare.com/?to=/:account/r2) and [Zero Trust](https://one.dash.cloudflare.com) in Cloudflare, and run this:

```bash
git clone https://github.com/sudarkoff/double-ender
cd double-ender
npm ci
npm run setup
```

It asks for an address, your email address and a Cloudflare token, and gives you a link that makes the token. Running it again is safe, because it reuses what is there.

**To update,** run `git pull`, `npm ci` and `npm run deploy`. The first time, it opens Cloudflare's sign-in page.

**To let someone else host,** add their email address to the double-ender sign-in in Cloudflare, under **Zero Trust > Access controls > Applications**. Every host sees all the recordings.

**To download a take,** run `node --env-file=.env.takes tools/fetch-take`. Setup put a key in `.env.takes` that can only read the recordings. Keep that file private.

**Files are deleted after 90 days,** so keep your own copies.

## What it does

- **Records at the source.** Each browser records its own camera and microphone, so a bad connection hurts the call but not the recording.
- **Keeps everyone separate.** Each camera and each microphone gets its own track, with nothing added: no watermarks, names or timestamps. The view buttons, such as **Side by side** and **Speaker**, change only what the host sees on screen, not what is recorded.
- **Saves to disk first.** Every few seconds of the recording are saved on that person's computer, then uploaded during the call.
- **Checks what it saved.** A built-in [producer](#the-producer) opens the recording while it's being made, and tells the host about a problem while there is still time to fix it.
- **Picks up where it left off.** After a crash or a lost connection, opening the same link uploads whatever is missing.
- **Tells your agent when it's ready.** When a recording is complete, a manifest appears in storage. It lists every file and when each one started, so your agent can line them up.

Guests open a link. They don't install anything or create an account. You can add another guest in the middle of a call, as long as nothing is being recorded, and rename a session before or after you record it. A session without takes can be deleted from the list.

| Before | After |
| --- | --- |
| ![Everyone is in the call and ready, with a large Record button](docs/images/ready.png) | ![Everything is here: the take is ready, with each person's quality and size](docs/images/done.png) |

### The producer

The producer helps you get a good recording before anyone leaves the call. Each person's computer opens every piece of sound it has just saved, and one picture from every few seconds of video. It looks at the saved files because they can be bad while the call sounds fine.

**During a take,** the host sees one warning at a time, and it says what to do. For example: "Maya's microphone is distorting. Ask them to move back a little."

| What it finds | When the host hears about it |
| --- | --- |
| Sound that is silent while the microphone works, or can't be opened | During the take |
| Sound that is distorted for more than a few seconds | During the take |
| Talking that is far too quiet | During the take |
| A picture that is black or frozen | During the take |
| Sound that is distorted for a moment | After Stop |
| A picture that went out of focus, or got much darker than at the start | After Stop |

**After you press Stop,** the page says whether your guest can go:

- **You have everything:** the recording is good, and all of it is uploaded.
- **You can say goodbye:** the recording is good, but someone has to keep their page open until the upload is done.
- **Stay on the call:** something is wrong, and the page lists each moment. You can play a problem with the sound, for yourself or for everyone, and then record that part again. If it doesn't matter, press **It's fine**.

**When a computer can't keep up,** the recording comes first. The producer checks less, and the picture in the call gets smaller. If that isn't enough, the host is told whose computer is struggling.

Only the host sees any of this. The checks run in the browser, with no AI service and at no extra cost.

It has limits. It compares each picture with the start of the same take, so it doesn't notice a camera that was out of focus all along. It can also miss a soft face in front of a sharp background. The picture checks aren't tested in Safari yet.

### What it can't do

- **Phones, tablets and Firefox don't work.** Everyone needs a computer with an up-to-date Chrome or Edge, or Safari 26 or later on a Mac. Windows isn't tested yet.
- **Video is 1080p at 30 frames a second**, or whatever less the camera gives. There's no 4K yet.
- **A call has up to three guests.** That's as many as it has been tested with.
- **There's no hosted version.** You run it on your own Cloudflare account. That being said, if you'd pay for a service like this, tell us how much: [support@unleashyour.tech](mailto:support@unleashyour.tech).

### Two people on one computer

Connect two microphones through one audio interface. Browsers record only its first two channels, so one microphone has to be on channel 1 and the other on channel 2. The camera screen then shows a level for each side, and tells you when both sides carry the same sound.

Some interfaces put a mix on those channels, as the Focusrite Vocaster Two does with its current firmware. There, an audio routing app such as Loopback can pass the two microphones on as left and right.

## What it leaves to other tools

Editing, mixing, transcription, captions, noise removal and clips: that's for your agent, or you.

## Companion project: podcast hosting

[one-prompt-podcast](https://github.com/sudarkoff/one-prompt-podcast) publishes the finished episodes. It works the same way: you paste one prompt, and your agent sets up a podcast website and an RSS feed on your own Cloudflare account. double-ender records the call, your agent edits it, and one-prompt-podcast puts the audio online.

## How it runs

You host it yourself on Cloudflare: a Worker, a Durable Object for each session, a private R2 bucket for the files, and RealtimeKit for the live call.

### What it costs

double-ender is free. Cloudflare bills you for what you use, and each month has a free amount. These are its prices in December 2026:

| | Free each month | After that | One hour with one guest |
| --- | --- | --- | --- |
| [The call](https://developers.cloudflare.com/realtime/realtimekit/platform/pricing/) | 10,000 minutes, counted per person | $0.002 a minute | 120 minutes |
| [The backup of the call](https://developers.cloudflare.com/realtime/realtimekit/platform/pricing/) | 100 minutes | $0.01 a minute | 60 minutes |
| [Storage](https://developers.cloudflare.com/r2/pricing/) | 10 GB | $0.0185 per GB a month | about 6 GB |

So two one-hour episodes a month cost well under a dollar. Downloads are free. The uploads may need more computing time than the free Workers plan allows, which isn't tested. The paid plan starts at $5 a month.

<details>
<summary>What setup makes, for doing it by hand</summary>

1. Two private R2 buckets, `double-ender-recordings` and `double-ender-backups`, each with a lifecycle rule that deletes objects after 90 days. A session forgets its guests at the same time.
2. A RealtimeKit app with a preset called `speaker` that may send and receive audio and video, with simulcast turned on. Without simulcast the call sends the full camera picture and competes with the uploads.
3. A self-hosted Access application for `record.example.com/host`, with one policy that allows only your email address. The guests' pages must stay outside it.
4. A Cloudflare API token that can edit Realtime, and an R2 token that can read and write only the backup bucket.
5. These secrets, set with `npx wrangler secret put <name>`:

| Name | What it is |
| --- | --- |
| `ACCESS_TEAM` | `https://<your team>.cloudflareaccess.com` |
| `ACCESS_AUD` | The audience tag of the Access application |
| `CF_ACCOUNT_ID` | Your Cloudflare account ID |
| `REALTIME_APP_ID` | The ID of the RealtimeKit app |
| `REALTIME_API_TOKEN` | The Cloudflare API token |
| `BACKUP_ACCESS_KEY_ID`, `BACKUP_SECRET_ACCESS_KEY` | The R2 token |

Then `npm run build` and `npx wrangler deploy --domain record.example.com`.

Without the last five settings it still records, and people have to see and hear each other in another app. Without the last two, only the backup is missing. To run it without Access, for example on your own computer, set only `HOST_TOKEN` to a long random password and sign in with that.

</details>

### Remove it

This deletes your recorder and every recording that is still on Cloudflare:

1. In the double-ender folder, run `npx wrangler delete --config wrangler.deploy.json`.
2. In the Cloudflare dashboard, empty and delete the buckets `double-ender-recordings` and `double-ender-backups`, under **Storage & databases > R2**.
3. Delete the things called double-ender under **Realtime**, **Zero Trust > Access controls > Applications** and **Manage account > Account API tokens**.

### Test it

`npm test` runs the unit tests, and `npm run e2e` runs whole calls in Chrome. To test real calls too, put the last five secrets in a file and name it: `CALL_ENV=path/to/file npm run e2e`.

## Ready to copy and paste

- [Guest invitation](docs/guest-invite.md): what your guests need and what to expect.
- [Podcast editor prompt](docs/editor-agent-prompt.md): turns your AI agent into the editor for your show. Setup saves a copy as `editor-prompt.md`, with your install's details filled in.
- [Shorts skill](skills/edit-short/SKILL.md): teaches your agent to make vertical clips with captions. It's optional and needs a Mac with Apple silicon. It downloads about 3.5 GB, nearly all of it for Whisper, which your podcast editor uses too. It builds on [Vibe Editing](https://github.com/maddexritter-rgb/vibe-editing).

## Help and problems

[Open an issue](https://github.com/sudarkoff/double-ender/issues) for bugs and questions. Report security problems [privately](SECURITY.md). How it was built and measured is in [docs/development](docs/development).

## The name

In a [double-ender](https://en.wikipedia.org/wiki/Double-ender), each person on a remote call is recorded at their own end, and the recordings are put together afterwards.

## License

[MIT](LICENSE)
