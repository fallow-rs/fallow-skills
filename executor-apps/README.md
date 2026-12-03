# Executor apps for Fallow

This folder contains two [Executor](https://executor.sh) apps for Fallow. They stay separate so open-source discovery works without an account, because Executor hides apps that require unlinked accounts from MCP Skills discovery.

## Apps

- `fallow/` (published as [`@fallow/fallow`](https://executor.sh/apps/@fallow/fallow), `package.json` name `@fallow.executor.community/fallow`): zero-account open-source app. Loads the skills from `fallow-rs/fallow-skills` (`fallow/skills`) through `githubSkills` and wraps the public Fallow documentation MCP server (`https://fallow.tools/docs/mcp`).
- `fallow-cloud/` (published as [`@fallow/fallow-cloud`](https://executor.sh/apps/@fallow/fallow-cloud), `package.json` name `@fallow.executor.community/fallow-cloud`): authenticated app for Fallow Cloud. Wraps the hosted Fallow Cloud MCP server (`https://api.fallow.cloud/mcp`) with a Bearer API key account requirement and loads the `fallow-cloud-setup` skill.

## Install from the public directory

```bash
COMMIT="$(executor apps catalog | jq -r '.[] | select(.name == "@fallow/fallow") | .commit')"
executor apps install --package "@fallow/fallow" --commit "$COMMIT" --name "Fallow"

CLOUD_COMMIT="$(executor apps catalog | jq -r '.[] | select(.name == "@fallow/fallow-cloud") | .commit')"
executor apps install --package "@fallow/fallow-cloud" --commit "$CLOUD_COMMIT" --name "Fallow Cloud"
```

## Typecheck locally

Executor does not run `tsc` during deploy. Install dependencies into a temporary copy or without creating a lockfile, then typecheck:

```bash
for app in fallow fallow-cloud; do
  (
    cd "executor-apps/$app"
    npm install --no-package-lock
    npx -y -p typescript@7 tsc --ignoreConfig --noEmit --strict --skipLibCheck \
      --module nodenext --moduleResolution nodenext --target es2022 index.ts
    rm -rf node_modules
  )
done
```

Keep `node_modules` and lockfiles out of each app directory.

## Deploy and publish

Deploy an update to the `Fallow` Executor organization:

```bash
executor apps login
executor apps deploy --app "$APP_ID" --files ./executor-apps/fallow --message "Update fallow app"
executor apps deploy --app "$CLOUD_APP_ID" --files ./executor-apps/fallow-cloud --message "Update fallow-cloud app"
```

Publish a reviewed commit to `executor.sh/apps`:

```bash
COMMIT="$(executor apps history --app "$APP_ID" | jq -r '.[0].commit')"
executor apps publish --app "$APP_ID" --commit "$COMMIT"
```
