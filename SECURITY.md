# Security

Please report security problems privately, with [this form](https://github.com/sudarkoff/double-ender/security/advisories/new). Don't open a public issue for them.

Only the newest version gets fixes. To update, run `git pull`, `npm install` and `npm run deploy`.

## A known warning

`npm audit` reports a problem in `uuid`, which comes with Cloudflare's RealtimeKit ([GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq)). It is in the functions `v3`, `v5` and `v6`. RealtimeKit 2.2.0 uses only `v4` and `validate`, so double-ender isn't affected.
