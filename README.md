# dsh-fullagent

The DS Bot bot-team plugin, trimmed to what runs inside DeepSeek Harness on the desktop.
This is the base for the multi-agent R&D pipeline: role Bots, per-Bot skills and MCP,
group orchestration, and the DAG stage gates described in `docs/pipeline/`.

## What is here

- `ds-bot/` — the plugin: host (`src/host/`), client (`src/client/`, built to `client.js`), tests, dev bench.
- `link/` — source the phone-link bundle is built from. Kept because `npm run build` builds it into `ds-bot/link.js`.
- `docs/pipeline/` — the pipeline and gate definitions this fork implements.

## What is not here

The upstream Electron shell (`app/`), the mobile app (`mobile/`), docker, CI and the
browser-plugin bench are removed. None of them is needed to run the plugin on the DSH
desktop. The full upstream tree is kept next door in `../DS-Bot/` if you need to compare
or take a change from upstream.

## Use

```sh
cd ds-bot
npm ci
npm run harness     # once: the DSH packages the tests and the linter load
npm test
npm run build       # required after changing src/client/
```
