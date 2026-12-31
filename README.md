# double-ender

A call recorder for the browser. Everyone's audio and video is recorded on their own computer and uploaded while you talk. You get the raw files, ready for your own tools.

> **Status:** it records calls, and it is still being tested before its first real episode.

## Why I'm building this

Many of us already pay for a powerful AI agent, one that can cut a video, clean up the sound, write a transcript and pull out clips. Apps like Descript and Riverside charge for those same jobs, and they are becoming redundant.

There is one job my agent can't do for me: be in the room when the conversation happens. Someone has to capture each person in studio quality, on their own machine, and make sure that nothing gets lost when the Wi-Fi drops or a browser crashes.

That's all double-ender does. It records the call reliably and hands over the files. My agent downloads them and takes care of the rest, and yours can too.

## What it does

- **Records at the source.** Each browser records its own camera and microphone, so a bad connection hurts the call and leaves the recording alone.
- **Saves to disk first.** Every few seconds of the recording are saved on that person's computer, then uploaded during the call.
- **Picks up where it left off.** After a crash or a lost connection, opening the same link uploads whatever is missing.
- **Tells your agent when it's ready.** When a recording is complete, a manifest appears in storage. It lists every file and when each one started, so your agent can line them up.

Guests open a link in Chrome, Edge or Safari. They don't install anything or create an account.

### Two people on one computer

Connect two microphones through one audio interface. Browsers record only its first two channels, so one microphone has to be on channel 1 and the other on channel 2. The camera screen then shows a level for each side, and tells you when both sides carry the same sound.

Some interfaces put a mix on those channels, as the Focusrite Vocaster Two does with its current firmware. There, an audio routing app such as Loopback can pass the two microphones on as left and right.

## What it leaves to other tools

Editing, mixing, transcription, captions, noise removal, clips and publishing.

## How it runs

You host it yourself on Cloudflare: a Worker, a Durable Object for each session, a private R2 bucket for the files, and RealtimeKit for the live call.

### Set it up

You need Node, a Cloudflare account and a domain on it.

1. Make two private R2 buckets, `double-ender-recordings` for the recordings and `double-ender-backups` for the backup of the call.
2. Under Realtime, make a RealtimeKit app. Give it a preset called `speaker` that may send and receive audio and video, with simulcast turned on. Without simulcast the call sends the full camera picture and competes with the uploads.
3. Give both buckets a lifecycle rule that deletes objects after 90 days: `npx wrangler r2 bucket lifecycle add <bucket> delete-after-90-days --expire-days 90`. A session forgets its guests at the same time.
4. Under Zero Trust, make a self-hosted Access application for `record.example.com/host`, with one policy that allows only your email address. The guests' pages must stay outside it.
5. Make a Cloudflare API token that can edit Realtime, and an R2 token that can read and write only the backup bucket.
6. Set these with `npx wrangler secret put <name>`:

| Name | What it is |
| --- | --- |
| `ACCESS_TEAM` | `https://<your team>.cloudflareaccess.com` |
| `ACCESS_AUD` | The audience tag of the Access application |
| `CF_ACCOUNT_ID` | Your Cloudflare account ID |
| `REALTIME_APP_ID` | The ID of the RealtimeKit app |
| `REALTIME_API_TOKEN` | The Cloudflare API token |
| `BACKUP_ACCESS_KEY_ID`, `BACKUP_SECRET_ACCESS_KEY` | The R2 token |

7. Run `npm install`, `npm run build` and `npx wrangler deploy --domain record.example.com`, then open `/host` there.

To run it without Access, for example on your own computer, set only `HOST_TOKEN` to a long random password and sign in with that.

Without the last five settings it still records, and people have to see and hear each other in another app. Without the last two, only the backup is missing.

To download a take, `tools/fetch-take` needs an R2 token that can only read the recordings. Run it with `--help` to see its settings.

### Test it

`npm test` runs the unit tests, and `npm run e2e` runs whole calls in Chrome. To test real calls too, put the last five settings in a file and name it: `CALL_ENV=path/to/file npm run e2e`.

## Ready to copy and paste

- [Guest invitation](docs/guest-invite.md): what your guests need and what to expect.
- [Podcast editor prompt](docs/editor-agent-prompt.md): turns your AI agent into the editor for your show.

## The name

In a [double-ender](https://en.wikipedia.org/wiki/Double-ender), each person on a remote call is recorded at their own end, and the recordings are put together afterwards.

## License

[MIT](LICENSE)
