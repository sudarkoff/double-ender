# double-ender

A call recorder for the browser. Everyone's audio and video is recorded on their own computer and uploaded while you talk. You get the raw files, ready for your own tools.

> **Status:** in design. There is nothing to run yet.

## Why I'm building this

Many of us already pay for a powerful AI agent, one that can cut a video, clean up the sound, write a transcript and pull out clips. Apps like Descript and Riverside charge for those same jobs, and they are becoming redundant.

There is one job my agent can't do for me: be in the room when the conversation happens. Someone has to capture each person in studio quality, on their own machine, and make sure that nothing gets lost when the Wi-Fi drops or a browser crashes.

That's all double-ender does. It records the call reliably and hands over the files. My agent downloads them and takes care of the rest, and yours can too.

## What it does

- **Records at the source.** Each browser records its own camera and microphone, so a bad connection hurts the call and leaves the recording alone.
- **Saves to disk first.** Every few seconds of the recording are saved on that person's computer, then uploaded during the call.
- **Picks up where it left off.** After a crash or a lost connection, opening the same link uploads whatever is missing.
- **Tells your agent when it's ready.** When a recording is complete, a manifest appears in storage. It lists every file and when each one started, so your agent can line them up.

Guests open a link in Chrome or Edge. They don't install anything or create an account.

## What it leaves to other tools

Editing, mixing, transcription, captions, noise removal, clips and publishing.

## How it runs

You host it yourself on Cloudflare: a Worker, a Durable Object for each session, a private R2 bucket for the files, and RealtimeKit for the live call.

## Ready to copy and paste

- [Guest invitation](docs/guest-invite.md): what your guests need and what to expect.
- [Podcast editor prompt](docs/editor-agent-prompt.md): turns your AI agent into the editor for your show.

## The name

In a [double-ender](https://en.wikipedia.org/wiki/Double-ender), each person on a remote call is recorded at their own end, and the recordings are put together afterwards.

## License

[MIT](LICENSE)
