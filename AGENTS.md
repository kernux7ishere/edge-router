# EdgeRouter — Repo Rules

- **Lockfile sync (`package.json` + `bun.lock`)**: Cloudflare Workers Builds runs `bun install --frozen-lockfile`. Every commit that modifies `package.json` **must** regenerate and include `bun.lock` via `bun install` in the same commit. Never commit `package.json` without the matching `bun.lock`.
- **Verification before push**: Run `npm run typecheck` (both worker and web `tsconfig`) and targeted `npx vitest run <test>` checks. On low-RAM hosts (2 GB, no swap), run Vitest with `--maxWorkers=1` or targeted test files instead of full parallel runs.
- **Deploy path**: Push to `main` on GitHub so Cloudflare Workers Builds deploys automatically. Do not run `wrangler deploy` directly from Lightsail.
- **Secrets & live KV**: Never commit, log, or paste API keys, tokens, or real KV values. Never mutate production credentials/keys without explicit instruction.
- **No unapproved cron/services**: Do not add Cron triggers (`[triggers] crons`) or re-enable disabled sidecar services without explicit user approval.
