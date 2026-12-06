# Release brief - Harness 0.2.19

Status: **PUBLISHED 2026-12-06: container image and binaries at 14:38 UTC (tag `v0.2.19`, build
d3487e2), npm at 15:22 UTC, site deployed.** Gate passed on the source image (build cc5a78f);
post-publish check on the released image passed.

## What is in it

One fix. A lane woken from a suspend no longer hangs on sockets that died while it slept.

- Every request that is not a model-provider call opens a fresh socket (`keepalive: false`): MCP
  requests and notifications, the MCP OAuth token refresh, the telemetry exporter, the
  subscription broker's token mint, `web_search`, `web_fetch`, the control-plane calls.
- A `Connection` header configured on an MCP server is dropped, so it cannot put the socket back
  in the pool.
- 14 inserted lines across 5 engine files, plus `test/fresh-socket.test.ts`. No schema migration.
  1,053 tests, lint and typecheck clean on cc5a78f.

Not in it: the wall-clock correction after a resume on a host that does not set the clock. The
two hosts that showed it are to be re-tested first; a fix is built only if they still do.

## Why now

The fault was first seen on 2026-09-25 and never went away: on one fleet, 60-second first calls
per week since mid-September ran 30, 61, 0, 4, 17, 1, 3, 1, 4, 6, 0, 3. Low, and never zero. Each
one costs a person a minute of dead air at the start of a run.

## The gate

Run on an operator's test workspace, four lanes (one chat lane, three job lanes), as a test
account. Method for the wake drill: end a run, suspend the machine by hand, wait past 60 s, start
the next run, and read the duration of every app call in that run. A wake counts as hung when any
app call runs to its 60 s timeout.

### 1. Failing baseline on 0.2.17 (13:19 to 13:38 UTC)

**5 of 6 wakes hung.** Three wakes lost both first calls (60,002 to 60,010 ms each), two lost one
of the two while the other answered in about 200 ms, one was clean. A hung run was marked started
66 to 69 s after it was created, and ran 75 to 82 s in all. Eight tool errors across the six
runs. Stopped at six wakes: the drill shows the fault, so it can prove the fix.

### 2. Same drill on the source image (13:42 to 14:04 UTC)

**0 of 12 wakes hung.** Every run succeeded, with no tool error. The longest app call in any run
was 260 ms. Runs were marked started 10 to 15 s after creation and ran 12 to 19 s in all.

The swap before it changed the image and nothing else: `/healthz` reports 0.2.19 build cc5a78f,
database `user_version` unchanged, the self file and every workspace file unchanged.

| | 0.2.17 | 0.2.19 source image |
| --- | --- | --- |
| Wakes hung | 5 of 6 | 0 of 12 |
| Tool errors | 8 | 0 |
| Telemetry arrival, p90 | 14.0 s | 1.9 s |
| Telemetry arrival, worst | 33.4 s | 2.0 s |

The telemetry row is a second result of the same change: the exporter was one of the pooled
callers, and on 0.2.17 even the one clean wake delivered its events 14 s late.

### 3. Representative runs on the source image (14:09 to 14:31 UTC)

**13 runs, 13 succeeded**, on all four lanes: a people-list ask with data calls, a follow-up
report, a small Deep Sourcing run to its spend cap (732 s, 66 tool calls, 3 compactions), a
research run (309 s, 46 tool calls), two alignment runs, and five calibration runs.

- 1 tool error in 322 tool calls, and it was the app refusing a malformed document body, which
  the agent corrected. No timeout, no transport error, no 429 or 5xx.
- No app call near 60 s. Telemetry rows for every run; worst arrival 1.7 to 2.1 s.
- Cache share of main-loop calls against the same run families on 0.2.17: 93 to 94%, 93 to 93%,
  91 to 91%, 92 to 93%. Cost per run in the usual range. No model retry, no fallback.

### 4. What a fresh socket costs

Measured on tools that are always alone in their turn, the same lanes on 0.2.17 against the
source image, p50: six tools moved between minus 29 ms and plus 11 ms, about plus 5 ms typical.

One pattern costs more: a turn that sends several app calls at once opens that many connections
at once. In the wake drill, where the model sent seven in one turn, the median call went from 54
to 85 ms (p90 unchanged, 188 to 185 ms). Accepted and noted: the batch still finishes sooner
than seven calls in seven turns.

## Not covered, and why it does not block

The sourcing stage was not run: the data provider's credits for the period were nearly spent and
the remainder was left for real users. It runs on the same lane, engine and app tools as the
calibration stage, which did five clean runs, so the transport change is exercised there.

## Found on the way, fixed in the next release

- A sub-agent child could not start on a lane with a raised policy budget: the child was not
  given the budget and refused the policy file at boot.
- After a run that hit this fault, reflection stored "this tool times out on the first attempt,
  retry first" as a lesson, once per hung run. Lanes that hit the fault in the field may hold
  such a note; worth a look after the upgrade.

## Rollback

Swap the image back to 0.2.17 or 0.2.18. No migration, so nothing to undo in the database.

## Not done by this release

Soak on a lane with real users and the fleet roll are the operator's, after the tag.

## Post-publish check on the released image

**Pass, 2026-12-06 14:40 to 14:48 UTC.** The four test lanes were moved from the source image to
`ghcr.io/carrara-labs/delta-harness:0.2.19` (index digest `sha256:1d28d969…4180`; the linux/amd64
manifest under it is `sha256:82a4a965…15e6`). Each swap changed the image and nothing else:
`/healthz` reports 0.2.19 and build `d3487e275ccda1f685f06651bde9ca8192f38bbc`, database
`user_version` unchanged, self file and workspace files unchanged.

- Two hand-suspend wakes on the chat lane: 0 of 2 hung. Runs started 4.4 and 5.2 s after
  creation and finished in 10.9 and 13.2 s; longest app call 241 ms; no tool error.
- One chat run on the awake lane (13.4 s) and one alignment run (124 s): both succeeded, no
  tool error.
- Telemetry arrival, worst per run: 0.9 to 2.0 s.

The published image behaves as the source image did.

## What was published, and how npm got there

Release run 47661935850 (the tag): verify, four binaries, the container and the GitHub release
succeeded at 14:38 UTC. **Its npm job failed**: the registry refused the stored publish token
(404 on the upload). Every version through 0.2.18 was published with that token, and npm is
removing direct publish for tokens of that kind in January 2027.

npm now publishes by trusted publishing: the package names this repository and `release.yml` as
its publisher, and the workflow needs no stored secret. `@carrara-labs/delta-harness@0.2.19` was
published at 15:22 UTC by the manual `npm-only` job of that workflow (run 47666335849, on main
at d6ad839, whose `src/` is the tag's). The tarball is the one the tag run built: same shasum,
`8869bd92716d24eabfd26d798cdff9305111d0c7`, with a provenance attestation. The site was deployed
after it and lists 0.2.19.

For the record, the first three re-runs failed because the publisher entry had not been saved on
npmjs.com; npm reports that only at verbose level ("OIDC token exchange error - package not
found") and then falls back to the token, which is why the error looked unchanged.
