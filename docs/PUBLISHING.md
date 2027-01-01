# Publishing to ClawHub

How this plugin is released to the ClawHub registry, written down on the day
of the fork's debut release (2026-10-18, `@fintlp/openclaw-meshtastic@2026.10.19`).
The contract below is the same one the meshcore sibling learned by rejection;
read it before the first publish attempt of any release: the registry's
inspector validates the packed artifact, not your intentions.

## Prerequisites

- The `clawhub` CLI on the publishing machine (`pnpm add -g clawhub`).
- A ClawHub account whose handle matches the package scope (ours: `@fintlp`),
  authenticated via `clawhub login` (device flow; `--no-browser` on headless
  boxes). Verify with `clawhub whoami`.

## The metadata contract (all required)

1. **Scope = owner.** Package name must be `@fintlp/openclaw-meshtastic`,
  mirrored in `openclaw.install.npmSpec` AND `openclaw.install.clawhubSpec`.
2. **Manifest display name.** Root `"name"` in `openclaw.plugin.json`
  (`scripts/sync-manifest.ts` preserves it; it only rewrites `channelConfigs`).
3. **Runtime entrypoints.** `openclaw.extensions`/`setupEntry` point at the
  TypeScript sources for dev, but `files` ships only `dist/**`. The built
  twins must be declared: `openclaw.runtimeExtensions: ["./dist/index.js"]`
  and `openclaw.runtimeSetupEntry: "./dist/setup-entry.js"`. Missing → publish
  blocked `package-entrypoint-missing`.
4. **Compat fields present:** `openclaw.compat.pluginApi`,
  `openclaw.build.openclawVersion` (`>=2026.10.5` / `2026.12.3` here).
  `compat.pluginApi` is the supported floor; `build.openclawVersion` is the
  host the plugin builds and typechecks against (the `openclaw`
  devDependency). CI also runs the tests on the floor host.
5. No warning is expected any more. The legacy `channelEnvVars` field (and
  its intentional `channel-env-vars` warning) was removed in v2026.10.32, and
  2026.12.2 validated with 0 warnings. A warning now is worth reading.

## Flow

```bash
git commit + push everything        # publish packages github:<owner>/<repo>@main
# version bump covers package.json AND npm-shrinkwrap.json
# (top-level name/version + packages[""].name/version — the shrinkwrap ships)
npm run sync-manifest && npm run build && npm test && npm run typecheck && npm run cli-smoke
clawhub package validate .          # expect PASS with 0 warnings (timeout note below)
clawhub package publish . --dry-run # verify payload files + source commit
clawhub package publish . --changelog "$(awk '/^## <VERSION>/{f=1;next} /^## /{f=0} f' CHANGELOG.md)"
```

- Validate can time out on a slow connection: plain `validate` downloads the
  OpenClaw npm archive (about 103 MB for 2026.10.5) and gives up with
  "OpenClaw npm archive download timed out". After `npm ci`, point it at the
  installed copy: `clawhub package validate . --openclaw ./node_modules/openclaw`
  (used for 2026.12.2). The server-side inspector still runs on publish.
- `--changelog` is the ONLY per-release text on the registry versions page:
  no retroactive edit exists. The versions page renders it as RAW markdown:
  asterisks and backticks display literally. Keep each release's CHANGELOG
  section plain enough to read with markup shown (emphasis by wording, code
  refs without backticks).
- After `git tag -a v<ver> -m …` + `git push --follow-tags`, cut the GitHub
  release with the same awk-extracted section as the body, then verify the
  body actually landed (`gh release view v<ver> --json body`).
- A blocked attempt triggers a ~46 s rate-limit reset: wait it out, never
  retry in a loop. Inspector reports land in `reports/` (gitignored).
- New releases stay off public install surfaces until automated security
  scans finish (registry review window: normal). Check with
  `clawhub package inspect @fintlp/openclaw-meshtastic`.

## Security pre-check with ClawScan (before every publish)

ClawHub scans every submitted version with ClawScan and shows the verdict on the plugin page. A finding cannot be fixed on a published version, only by a new release, so run the same scan locally first. Added on 2026-12-13, after openclaw-meshtastic 2026.12.4 was marked suspicious for a security check that failed open.

ClawScan (`@openclaw/clawscan`, from github.com/openclaw/clawscan) has a `clawhub` profile that matches ClawHub's production setup. For a plugin it runs the A.I.G MCP code audit (`aig-mcp`) over the plugin without `node_modules`, then the same evidence-only judge. It needs Docker running and an OpenAI API key, and each run costs some API usage. The scan uses an LLM: a clean local result lowers the risk of a finding, it does not guarantee a clean ClawHub verdict.

Setup, once per machine. Store the key in the macOS Keychain; it never goes into a file, a repo or a chat. Copy the key with the copy button on the OpenAI page, then read it from the clipboard: the interactive `-w` prompt of `security` accepts only 128 characters and silently cuts longer OpenAI keys (the API then answers 401). Clear the clipboard afterwards.

```bash
npm install -g @openclaw/clawscan
security add-generic-password -U -a "$USER" -s clawscan-openai -w "$(pbpaste)"
pbcopy < /dev/null
```

Check the key before a scan: `curl -s -o /dev/null -w '%{http_code}' https://api.openai.com/v1/models -H "Authorization: Bearer $(security find-generic-password -a "$USER" -s clawscan-openai -w)"` must print 200. The scanner runtime image is about 4 GB; if the first scan fails with "docker: unexpected EOF", pull it once with `docker pull ghcr.io/openclaw/clawscan-runtime:latest`.

Scan the packed package, not the source tree: ClawHub scans the published artifact (dist, manifest, README, bundled skills). From the clean release worktree, after `npm ci` and `npm run build`:

```bash
mkdir -p /tmp/clawscan-pre
npm pack --pack-destination /tmp/clawscan-pre
cd /tmp/clawscan-pre
tar xzf fintlp-openclaw-meshtastic-*.tgz
OPENAI_API_KEY="$(security find-generic-password -a "$USER" -s clawscan-openai -w)" clawscan /tmp/clawscan-pre/package --profile clawhub --output /tmp/clawscan-pre/report.json
```

What to expect: the scan takes about 25 to 30 minutes per package and ends with a summary. Publish only when it shows `issues_found: 0`, `gate: pass`, `clean: 1` and `errors: 0`. The judge's verdict in the report must be `benign` (`jq '.judge.result.verdict' /tmp/clawscan-pre/report.json`). A run that ends with "scan incomplete" or "judge not started" has checked nothing: read the scanner error in the report (an invalid key shows as 401, a broken image pull as "docker: unexpected EOF"), fix it and scan again. After a clean scan, confirm that the package you publish is the one you scanned: build from the merge commit in a clean checkout and compare `dist/`, README, manifest, shrinkwrap and bundled skills with the scanned `package/` folder (`diff -r`).

Read the verdict and every finding before publishing. Fix real findings in the release PR and scan again. If a finding is a false positive, note why in the release PR; publish only with maintainer review.

After publishing, fetch ClawHub's own report for the record:

```bash
clawhub scan download @fintlp/openclaw-meshtastic --kind plugin --version <VERSION> -o /tmp/clawscan-pre/clawhub-report.zip
clawhub package moderation-status @fintlp/openclaw-meshtastic
```

### Screening record

| Version | Local ClawScan (clawhub profile) | ClawHub scan |
|---|---|---|
| 2026.12.4 | not run (the step did not exist yet) | MT suspicious: unknown gateway firmware failed open (fixed in 2026.12.5); MC clean |
| 2026.12.5 | both clean, verdict benign | both clean |
| 2026.12.6 | both clean, verdict benign | both clean |
| 2026.12.7 | both clean, verdict benign | MT suspicious: turn budget kept made-up sender ids after account-cap drops (fixed in 2026.12.8); MC not published |
| 2026.12.8 | both clean, verdict benign | MT clean; MC suspicious: inbound replay check lets a DM through when the durability store fails (fail-open since 2026.10.15, fixed in 2026.12.9) |
| 2026.12.9 | both clean, verdict benign (run 1 on the pre-fix commits also clean; the release waited for a watchdog cleanup fix and was scanned again) | both clean |
| 2026.12.10 | both clean, verdict benign | both clean |
| 2026.12.11 | both clean, verdict benign (run 1 marked MT suspicious: HTTP fromradio reply read without a size limit; fixed before release and scanned again) | both clean |
| 2026.12.12 | both clean, verdict benign (run 1 marked MT suspicious: sensor alert note carried the mesh-supplied node name and sensor text into the main session; fixed before release, the note now holds only node id and channel, and scanned again) | both clean |
| 2026.12.13 | both clean, verdict benign | both clean |
| 2026.12.14 | both clean, verdict benign | both clean |
| 2026.12.15 | both clean, verdict benign | both clean |
| 2026.12.16 | both clean, verdict benign (the first MT run ended with a model timeout and was repeated) | both clean; MT only a day after the upload, because ClawHub's scanner first ended several times without a verdict (openclaw/clawhub#5442). The dependency check gave no result for both |

Add a row for every release.

If ClawHub's checks end as `failed` without a finding (`clawhub package publication @fintlp/openclaw-meshtastic --version <VERSION>` shows the state), the failed attempt keeps the version number, and a second publish of the same version is refused. Do not raise the version: open an issue in openclaw/clawhub with the attempt id. ClawHub can repeat the checks on the original upload.

## Release rules (issue #62; verified 2026-11-18)

`dist/` is gitignored and `prepack` rebuilds it, the README ships in the package, and `clawhub package publish` reads the GitHub source on `main`. So:

1. **Tag the exact tested commit.** Never "tag HEAD": take the SHA that was live-tested and tag that explicitly.
2. **Build in a clean worktree whose folder is named `openclaw-meshtastic`.** The bundler derives an identifier from the folder name. Verified: the same commit built in a folder called `other-name` differs from the `openclaw-meshtastic` build in exactly one file, `dist/index.js` (`openclaw_meshtastic_default` vs `other_name_default`). That is cosmetic, but it breaks a byte-exact comparison.
3. **Compare the built `dist/` with the code that was live-tested** (`diff -r`) before publishing. Expect zero differences. Compare the unpacked content, not the checksum of the `.tgz`: `npm pack` on Linux and on macOS compresses the same files differently. Do not build in a folder that a cloud service syncs (for example iCloud Drive): copies such as `index 2.js` can appear in `dist/`.
4. **Publish before later docs changes reach `main`.** Docs-only commits landing between the tested commit and the publish ship in the package (the README is part of it) and make the published artifact differ from the tested one.
5. **Send one direct message from the terminal, on a real node, before every release.** Run the release build in a gateway that is connected to a test node and send to another node of your own: `openclaw message send --channel meshtastic --target '!<node-id>' --message "Release test, no reply needed."`. It must report the message as sent, and the gateway log must show no reconnect. CI (`npm run cli-smoke`) checks that the command loads the plugin and goes through the gateway, but it has no radio. From 2026.12.9 to 2026.12.13 the command failed on some OpenClaw versions and setups, and no release step noticed it.

## After publish

- **Trust `provenance-invalid` is expected.** `openclaw plugins inspect` reports it for community-channel ClawHub plugins. Per the host code read on 2026.11.3 (`resolvePluginTrust`), only packages from the official catalog on the `official` channel are `trusted-official`; a community plugin cannot reach that state, and it does not clear when the scan passes. The signal to watch is the scan status: `clawhub package moderation-status @fintlp/openclaw-meshtastic`.

- The installed checkout on the gateway host
  (`~/.openclaw/plugins/openclaw-meshtastic`, remote name `fork`) syncs to the
  tag: `git fetch fork --tags && git checkout v<ver> && npm ci && npm run build`.
- **Docs-only releases: no gateway restart**: the running plugin reports the
  old version string until its next natural restart, behavior identical.
  Releases carrying code that changes OUR production path (TCP) get an
  owner-approved restart; code paths we don't run can ride the next natural
  restart.
- The catalog page's compatibility banner is computed registry-side at
  publish time; proving the current state needs a browser reload by a human
  (the banner is client-rendered; fetches of the page show README only).

## Topics on ClawHub

Topics decide in which searches a listing appears, after its name and before its summary. Checked in the ClawHub source on 2026-12-29:

- At most 5 topics for each listing. More than 5 fail the publish. Some names are reserved, for example `openclaw` and `official`.
- The `keywords` in package.json do not become topics of a code plugin. Set the topics with `--topics` or on the plugin page.
- The owner can change topics on the ClawHub page at any time, without a new version. That works for the plugin and for the skill.
- A publish without `--topics` keeps the stored topics. A publish with `--topics` replaces them, so keep the command and the page the same.

Topics of the plugin and of `meshtastic-connect`: `meshtastic`, `lora`, `mesh`, `off-grid`, `radio`. Use only words that are true for the plugin.

## Publishing the skills

`skills/meshtastic-connect` is a separate ClawHub listing (`@fintlp/meshtastic-connect`) with its own semantic version. It is not in the plugin package (`files` in package.json does not include `skills/`), so a plugin release never updates it, and it must be published on its own. Written down on 2026-12-06 after the live 1.0.4 drifted from GitHub: the published text kept an old OpenClaw floor for weeks, and one version was published from an uncommitted copy.

Rules:

1. **GitHub first.** Publish only a SKILL.md that is merged on `main`, never a local edit. Pass the source flags so the ClawHub version points at the exact commit.
2. **One changelog.** Add a section to `skills/CHANGELOG.md` before publishing (`## meshtastic-connect <version> - <date>`). Its body is the `--changelog` text. There is no retroactive edit on ClawHub.
3. **Keep it true to the plugin.** `src/skills.test.ts` checks the stated OpenClaw floor against package.json, the description length (under 160 characters, the OpenClaw guidance), the homepage link, the fences and the changelog section. When a plugin release changes a default, a limit, a CLI flag or the floor, update the skill in the same PR.

Flow (on the machine with the logged-in `clawhub` CLI, from a clean checkout of `main`). The `CHANGELOG.m[d]` glob is deliberate: some terminals mangle `.md` filenames on paste. Category slugs are what the ClawHub list shows as categories; check them in the dry-run output.

```bash
git pull
SHA=$(git rev-parse HEAD)
VER=1.1.1
NOTES=$(awk "/^## meshtastic-connect $VER /{f=1;next} /^## /{f=0} f" skills/CHANGELOG.m[d])
clawhub skill publish skills/meshtastic-connect --slug meshtastic-connect --name "Meshtastic Connect" --owner fintlp --version "$VER" --changelog "$NOTES" --categories communication,integrations --topics meshtastic,lora,mesh,off-grid,radio --source-repo fintlp/openclaw-meshtastic --source-commit "$SHA" --source-ref main --source-path skills/meshtastic-connect --dry-run
```

Display name: `--name` appears to take effect only when a skill is first created. On an update of an existing skill ClawHub keeps the stored name and ignores `--name`, even though the dry-run prints the new one (seen with clawhub CLI 0.27.0 on meshtastic-connect 1.1.1, which still shows the slug as its name). Pass `--name` anyway so a new listing starts right; change the name of an existing listing on ClawHub itself.

Read the dry-run output, then run the same command without `--dry-run`. Afterwards:

```bash
clawhub inspect meshtastic-connect --versions
clawhub inspect meshtastic-connect --version "$VER" --file SKILL.md
```

The second command fetches the published SKILL.md; it must match `skills/meshtastic-connect/SKILL.md` at that commit. Check the security scan on the ClawHub page (it showed "Clean" for 1.0.4). If a scan flags something, fix it in the repo and publish a new patch version.
