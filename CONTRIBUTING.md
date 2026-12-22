# Contributing

Issues and pull requests are welcome. By opening a pull request you agree that your contribution is licensed under the MIT licence of this repository (see `LICENSE`). New runtime dependencies must use a permissive licence, or be added to the reviewed exceptions in `scripts/check-licenses.mjs` with a README note; `npm run licenses` checks this. Run `npm ci`, `npm run typecheck` and `npm test` on Node 24 before you open a pull request.

## Radio tests

`radio-tests/` holds the tests on real radios. They have two parts:

- The offline part (`radio-tests/**/*.test.ts`) runs with `npm test` and in CI. The radio is simulated.
- The on-air part needs a running gateway, its radio and a test node of your own. It runs only on the machine with the gateway, never in CI. See [radio-tests/RUNBOOK.md](radio-tests/RUNBOOK.md).

If your change adds something that only shows on a real radio, add a case to `radio-tests/meshtastic/cases.ts` and a line to the table in the runbook. On a gateway host with unattended runs installed, new cases run by themselves after the next plugin update, once the copy of the repository there is updated.

`radio-tests/core/` and `radio-tests/install-auto.sh` are shared with openclaw-meshcore. Change them in both, on branches with the same name.

## Use placeholder data

This repository is public. Docs, tests, commit messages and pull request text must never contain real data from a real setup. Use these placeholders:

| Kind | Use | Not |
| --- | --- | --- |
| IP address | `192.0.2.x`, `198.51.100.x`, `203.0.113.x` (RFC 5737 documentation ranges) | your LAN addresses |
| Phone number | `+15555550123` (fictional 555-01xx range) | a real number, also not your own |
| Coordinates | `51.500729, -0.124625` or `51.4779, -0.0015` (fixed point `515007290`, `-1246250`) | your home or node position |
| Node id | `!a1b2c3d4`, `!aabbccdd`, `!00000002` | ids of real nodes |
| Names | `Home Gateway`, `Hilltop Router`, `@mybot` | real node, agent or person names |
| Paths | `~/.openclaw/...`, `/Users/you/...` | a real user name |
| Email | `name@example.com` | a real address |

## Privacy guard

The `privacy-guard` workflow checks every pull request and every push to `main`: added lines, commit messages, and the pull request title and body. It fails on real-looking phone numbers, IPv4 addresses outside the documentation ranges, precise coordinates other than the examples above, personal home paths and email addresses. It also checks a private denylist (names, numbers, places) that is stored in the `PRIVACY_DENYLIST` Actions secret and never in the repository. Findings name the file, line and rule, never the matched text.

A line that must keep such a value on purpose can carry the comment `privacy-guard: allow`. Use it rarely.

### Approving a finding

`privacy-guard` is a required check on `main`, so a pull request with a finding cannot be merged until the finding is fixed or approved. Only the maintainer can approve: add the `privacy-approved` label to the pull request. The check runs again and passes only when the label was applied by a login listed in `PRIVACY_APPROVERS` in the workflow. A label added by anyone else does not count.

An approval covers only the commits that were reviewed. Every new push removes the label, and the check fails again until the maintainer adds it again. After the merge, the check on `main` accepts the approval of the merged pull request.

The same check can run on your machine before each commit:

```
git config core.hooksPath .githooks
```

The hooks read the private denylist from `~/.config/openclaw-privacy/denylist.txt` (one term per line, matched case-insensitively as a whole word, `#` starts a comment), or from the file named in `PRIVACY_DENYLIST_FILE`. Without that file only the generic checks run.

To check a branch by hand:

```
node scripts/privacy-guard.mjs --range origin/main..HEAD
```
