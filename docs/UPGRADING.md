# Upgrading Pictaria Server

Moving an existing install to a newer Pictaria Server release.

Upgrades are forward-automatic: schema migrations run at boot, and established
installations receive a verified snapshot before any migration that changes
persisted state. A fresh, complete backup is still a prerequisite for every
upgrade.

## Before you upgrade

1. **Read the release notes.** [CHANGELOG.md](../CHANGELOG.md) lists new
   settings, new environment variables, and any compatibility notices for the
   release you are moving to.
2. **Create a fresh backup and confirm it completed.** Use **Back up now** in
   Settings → Backups, then confirm the newest snapshot is complete. From
   v1.2.7 on, you can also run the command in [BACKUP.md](BACKUP.md). If
   snapshots are failing, fix that first. This manual pre-upgrade snapshot is
   the recovery point for an ordinary code-only release.
3. **Note the snapshot name and running version.** Settings → Server shows
   `Pictaria Server v<version>`. You need it to roll back, or to report a
   problem.

If you are also changing Immich, see its separate
[upgrade checks](IMMICH-COMPATIBILITY.md#before-upgrading-immich). That guide explains
[API-key rotation](IMMICH-COMPATIBILITY.md#replacing-or-rotating-an-api-key)
and the distinction between a normal upgrade and an optional
[recognition reset](IMMICH-COMPATIBILITY.md#recognition-resets-and-saved-person-filters).
Pictaria backups do not include Immich's data.

## Upgrade — Docker

```sh
PICTARIA_RELEASE=v1.5.1 # replace with the release you are installing
curl -fsSL -o docker-compose.release.yml \
  "https://raw.githubusercontent.com/pictaria-ai/pictaria-server/${PICTARIA_RELEASE}/docker-compose.yml"
diff -u docker-compose.yml docker-compose.release.yml
```

Review the difference. If you customized ports, bind mounts, or environment
pass-throughs, reapply those site-specific changes to
`docker-compose.release.yml`. A tagged release file defaults to its matching
versioned image tag. That name identifies the intended release, but a tag by
itself is not a cryptographic digest. The publish workflow records the
multi-platform manifest digest in its job summary; after verification, that
digest is copied into the corresponding GitHub Release. For strongest
verification, use that recorded digest. Verify the resolved release name before
continuing:

```sh
docker compose -f docker-compose.release.yml config --images
```

The printed image must end in the numeric image version corresponding to the
source release you selected (`v1.5.1` uses image tag `1.5.1`). Next, make a
rollback definition from the currently running Compose file. It should already
resolve to the version you noted under Settings → Server; verify it before
replacing the active definition:

```sh
cp docker-compose.yml docker-compose.previous.yml
docker compose -f docker-compose.previous.yml config --images
mv docker-compose.release.yml docker-compose.yml
docker compose config --images
docker compose pull
docker compose up -d
```

The first image must name the version that was running before the upgrade and
the second must name the release you are installing. Do not continue unless
both are explicit versions. `PICTARIA_IMAGE_TAG` is an escape hatch for
deliberate testing; do not leave it set during a normal release upgrade.

If you build the image from a local checkout instead of pulling the published
one:

```sh
test -z "$(git status --porcelain)" || {
  echo "Stop: preserve or reconcile local changes before upgrading."
  exit 1
}
PICTARIA_RELEASE=v1.5.1 # replace with the release you are installing
git fetch --tags --prune
git switch --detach "$PICTARIA_RELEASE"
docker compose build --no-cache && docker compose up -d
```

From v1.3 on, the build installs Alpine's current security fixes, so it needs
access to Alpine's package server (`dl-cdn.alpinelinux.org`). `--no-cache`
matters: without it, Docker can reuse the packages from an earlier build on
the same machine. The `&&` keeps the running version if the build fails.

The guard stops before fetching or switching when the checkout has local
changes. A release tag installs reviewed release code; pulling `main` would
install the moving development branch instead.

Both paths recreate the container. Your data survives because it lives on the
`pictaria-data` volume rather than inside the container.

> **Warning:** if you changed the compose file so that `/data` is not on a
> named volume or a bind mount, recreating the container destroys your Curate
> decisions, tags, album rules, and settings. Check this before you upgrade,
> not after.

## Upgrade — bare Node

Use the latest patched Node 24 LTS release (**24.24.0 or later 24.x**),
matching the container and CI runtime recorded in `.node-version`.
If staying on Node 22, use **22.24.0 or later 22.x** for the
[December 2026](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases)
security fixes; Node 22 reaches end-of-life on April 30, 2027. Node 23 and
25 are already end-of-life and receive no security fixes. The package's
broader `engines` range describes API compatibility only, including those
odd-numbered lines; it is not a security-update recommendation.

For a runtime upgrade, including a newer **LTS** line, run the test suite
with the new Node version and rehearse startup,
database reads, and backup/restore against an isolated copy of existing data
before changing production. Keep the previous runtime/image and a complete
backup until the upgraded service has been verified. Changing only Node does
not introduce a Pictaria schema migration; changing the application release
at the same time may do so.

```sh
test -z "$(git status --porcelain)" || {
  echo "Stop: preserve or reconcile local changes before upgrading."
  exit 1
}
PICTARIA_RELEASE=v1.5.1 # replace with the release you are installing
git fetch --tags --prune
git switch --detach "$PICTARIA_RELEASE"
```

The guard stops before fetching or switching when the checkout has local
changes. Do not use `git pull` as the upgrade step; `main` is the moving
development branch, whereas version tags identify reviewed releases.

Then restart the process through whatever supervises it:

- **systemd** — `sudo systemctl restart pictaria-server`
- **launchd** — `kill` the process; `KeepAlive` relaunches it on the new code

Both service definitions are in [RUNNING.md](RUNNING.md). There is no install
step: Pictaria Server has zero npm dependencies. Do check the release notes
for a raised Node requirement — `engines` is `^22.16.0 || >=23.8.0` today, and
a build below it fails at boot rather than starting degraded.

If Server stops during an Enrich run, look in **Recent runs** after the
restart. The run shows **Cancelled** if it finished cancelling in time or
**Interrupted** if Server had to stop waiting. A run stopped by 1.4.0 or
earlier may show **Counts unavailable** or count interrupted photos as
failed. A queued job stays in the queue. Run it again to continue.

## What happens automatically on the first start

- **A pre-migration snapshot, when an established installation's
  persisted-state contract changes.** Before any store opens, Pictaria writes
  a complete snapshot named like
  `2026-08-18-14-30-pre-migration-v1-to-v2`. If the backup destination is
  unavailable or unadopted, or the snapshot comes out incomplete, startup
  stops and no migration runs — even when scheduled backups are disabled.
  That snapshot is retained on top of your configured retention count.
- **Schema migrations.** They run at boot and are one-way. A database that has
  completed a newer migration is not guaranteed to open under older code.
- **New settings take their defaults.** A value saved in the UI keeps
  overriding its environment variable until you clear it.
- **Smart Album schedules.** Enabled rules keep running if the Server can
  confirm them with the same `session-secret`. Otherwise it pauses them and
  marks them **Needs review**. Check the target and filters, then choose
  **Review & enable**.

## Verify the upgrade took

1. Settings → Server shows the new version.
2. The home page reports **Immich connected** with the expected Immich
   version.
3. On a frame, confirm photos still display and one remote or voice command
   still works.

For a scripted check, query the health endpoint with credentials:

```sh
umask 077
header_file="$(mktemp)"
trap 'rm -f "$header_file"' EXIT
read -rsp 'Pictaria password: ' pictaria_password; printf '\n'
printf 'X-App-Password: %s\n' "$pictaria_password" > "$header_file"
unset pictaria_password
curl -s -H "@$header_file" http://your-host:4080/api/health
```

This keeps the password out of shell history and process arguments. The
temporary header file is owner-only and removed when the shell exits.

The authenticated payload includes `serverVersion`, `protocolVersion`,
`minAppProtocol`, and the Immich status. Unauthenticated callers get only
`ok`, `service`, `time`, and `authRequired` — no version.

## Rolling back

The safe path depends on whether startup migrated persistent state:

- **A named `pre-migration-v…-to-v…` snapshot was created.** Stop the server,
  restore **every** role from that snapshot — including
  `persistent-state.json` — and start the matching older image or source tag.
  Never point the older release at state that completed the newer migration.
  Restoring the snapshot clears the pending-upgrade marker, so a later retry
  can create a fresh recovery point and migrate safely.
- **No persisted-state migration occurred.** If the release notes explicitly
  say the persistent-state contract is unchanged and no named pre-migration
  snapshot appeared, stop the server and return to the previous image or
  source tag without restoring data. This preserves work performed after the
  upgrade. Keep the manual pre-upgrade snapshot as the emergency recovery
  point; restoring it discards changes made since it was taken.
- **You are unsure whether persisted state changed.** Stop the server and
  restore the complete manual pre-upgrade snapshot before starting the older
  release. Do not guess about downgrade compatibility.

Use the command for your installation type to stop Pictaria and keep it
stopped while files are restored or versions are switched:

```sh
# Docker
docker compose stop pictaria

# Linux bare Node (systemd)
sudo systemctl stop pictaria-server

# macOS bare Node (launchd)
launchctl bootout gui/$(id -u) \
  ~/Library/LaunchAgents/com.example.pictaria-server.plist
```

For Docker, restore the previously versioned `docker-compose.previous.yml` as
`docker-compose.yml` and pull that prior image. Confirm its `image:` line names
the prior version before starting it. For a source install, switch to the prior
version tag. If you need to restore a snapshot, follow
[Restoring](BACKUP.md#restoring) while Server is stopped. Do not reset the
installation.

After the prior version and, when required, the complete snapshot are in place,
restart with the matching command:

```sh
# Docker
docker compose up -d pictaria

# Linux bare Node (systemd)
sudo systemctl start pictaria-server

# macOS bare Node (launchd)
launchctl bootstrap gui/$(id -u) \
  ~/Library/LaunchAgents/com.example.pictaria-server.plist
```

If you changed the example launchd filename, use your actual plist path in
both commands.

## Pictaria Frame and the protocol handshake

Pictaria Server and Pictaria Frame version independently. A handshake governs
the pairing: the server reports `protocolVersion` and `minAppProtocol` in the
authenticated health payload and in the first event on every stream, and
Frame compares both against the protocol it speaks.

**Upgrade the server first, then Pictaria Frame.** A newer server with an older
Frame release is the tolerated direction; the reverse is not guaranteed.

What Frame does with each outcome:

- **Server newer, Frame still supported** — everything Frame already knows
  keeps working, and it tells you the server speaks a newer protocol and that
  updating Pictaria Frame unlocks the rest.
- **Frame below the server's minimum** — Frame refuses and tells you to update
  Pictaria Frame. This happens only on a release that explicitly drops support
  for older Frame releases, which the changelog calls out.
- **Server predates protocol versioning** — still works; Frame suggests
  updating the server.

Today the server speaks protocol 1 and requires Frame protocol 1, and Pictaria
Frame speaks protocol 1 — there is no skew in either direction yet.

## Immich upgrades are a separate decision

Upgrading Pictaria Server never requires upgrading Immich unless the release
notes say so. Immich upgrades have their own prerequisites and their own
pre-flight checklist — see
[Immich compatibility](IMMICH-COMPATIBILITY.md), "Before upgrading Immich."

Do not upgrade both on the same day. If something breaks afterwards, you want
to know which upgrade caused it.

## Upgrading to v1.5.1

From v1.5.0, nothing changes in your saved data. The Enrich database stays
at schema **24**, settings at version **13** and persistent state at version
**31**. Server takes no pre-migration snapshot. If you are upgrading from
v1.4.0 or earlier, read the [v1.5.0 upgrade notes](#upgrading-to-v150)
before you start.

**If you use OpenAI for spoken answers, update before January 6, 2027.**
OpenAI shuts down its earlier speech models that day. You do not need to
change any settings. Pictaria now uses `gpt-realtime-2.1-mini`, even if an
earlier model is saved. It needs a paid OpenAI account and can sometimes
change a word.

Pictaria uses `coral` in place of `fable`, `nova` and `onyx`. Speeds above
1.5 count as 1.5. OpenAI speech is always WAV. `OPENAI_TTS_FORMAT` no
longer has an effect. ElevenLabs is unchanged.

**Going back to v1.5.0.** Version 1.5.0 cannot use `gpt-realtime-2.1-mini`.
If you entered that model in Settings → Voice TTS or `OPENAI_TTS_MODEL`,
change it back to `gpt-4o-mini-tts` there before you go back.

Stop Server and start v1.5.0 with the same data. You do not need to
restore a backup. OpenAI speech stops working on v1.5.0 on January 6, 2027.

## Upgrading to v1.5.0

If you are upgrading from v1.3.1 or earlier, read the
[v1.4.0 upgrade notes](#upgrading-to-v140) before you start. If you skip
1.4.0, use the snapshot from your direct upgrade to return to your
previous version. For example, from 1.3.1 the snapshot name ends in
`pre-migration-v29-to-v31`.

From 1.4.0, settings move from version **12** to **13** and persistent state
from **30** to **31**. The Enrich database stays at schema **24**. After the
upgrade, **AI requests at once** is 1 for every provider. Enrich sends one
photo at a time until you raise that number under Settings → AI Providers.
Allow space for a complete copy of your Pictaria data in the backup folder.

A run that is in progress when you upgrade stops, as before. Finished photos
are kept. Photos whose requests were interrupted can run again.

**Returning to 1.4.0** requires a restore. If you start 1.4.0 on the
upgraded data, it refuses to start because settings version 13 is newer
than the version it supports (12). Restoring only `settings.json` would
still leave persistent state at version 31, which 1.4.0 cannot open.
Stop Server and follow [Rolling back](#rolling-back) using the entire
`pre-migration-v30-to-v31` snapshot, including `persistent-state.json`.
You lose decisions and other local changes made after the snapshot.
Restoring Pictaria does not undo writes already made in Immich.

If you only want the old behavior back, you do not need the old Server. Set
the number to 1.

## Upgrading to v1.4.0

If you are upgrading from v1.2.7 or earlier, read the
[v1.3.0 upgrade notes](#upgrading-to-v130) before you start.

From 1.3.1, Enrich moves from schema **23** to **24** and persistent
state from **29** to **30**. Settings stay at **12**. Allow room for the
automatic snapshot and the new indexes. The migration adds columns and
indexes in place, and clears the saved progress of library discovery.
It does not start a library scan or call an AI provider.

Existing photos start with an unknown owner. The first Daily Enrich or
Library sweep after the upgrade reads the whole library list once to fill in
the owners, even if the last full read was less than a day ago. Reading the
list does not analyze any photo again. It can take a few minutes in a large
library. If that run stops halfway, the next one continues. After that, Enrich
normally reads the whole list once a day again.

If you do not use Daily Enrich, start a **Library sweep** on the Enrich page.
Queued photo groups and retries do not read the library list.

Until a photo's owner is known, the queues handle it as before. Once Server
can also identify its account, previously failed tags and captions for other
known owners move to **waiting**. This normally takes a few minutes and needs
no click. For a failed Curate job, click to retry on Curate.

**Returning to 1.3.1** requires a restore. The old Server refuses to open
version 30. Stop Server and follow [Rolling back](#rolling-back) using the
entire `pre-migration-v29-to-v30` snapshot, including `persistent-state.json`.
You lose decisions and other local changes made after the snapshot.
Restoring Pictaria does not undo writes already made in Immich.

## Upgrading to v1.3.1

v1.3.1 changes only the wording of startup, backup and error messages.
From v1.3.0, the Enrich database stays at schema **23**, settings at
version **12** and persistent state at version **29**. If you are upgrading
from v1.2.7 or earlier, read the [v1.3.0 upgrade notes](#upgrading-to-v130)
before you start.

If you have shared a Pictaria Server log or error message that contains "Refusing to start" or "is an invalid header value", check it for an API key or password, or part of one, and replace any you find. The same applies to the raw answer of a backup request, if you copied one from a script or the browser's developer tools.

**Going back to v1.3.0.** Stop the Server and start v1.3.0 with the same
data. You do not need to restore a backup. The old messages return.

## Upgrading to v1.3.0

Server 1.3 moves the Enrich database to schema **23**, Settings to **12**
and persistent state to **29**. From v1.2.7 these were 12, 7 and 15.
Before migrating an established installation, the Server verifies a complete
recovery snapshot, even when automatic backups are off. Allow space for it.
**Stop the old Server before starting 1.3.** The
[Server ownership lock](BACKUP.md#server-ownership-lock) prevents two
1.3 Servers from using the same Enrich database, even on different ports.
v1.2.7 and earlier do not use this lock. A v1.2.7 Server left running can
overwrite your upgraded settings.

**Immich versions.** Pictaria Server 1.3 is built and tested for Immich 4 and
newer. It still connects to Immich 2 and 3, but it is no longer tested on them,
so some features may not work there. This upgrade does not change your Immich.
If you also plan to move to Immich 4, do that separately and follow the
[one-time steps](IMMICH-COMPATIBILITY.md#one-time-steps-for-immich-4).

**Curate and AI.** Your Stacks, gold-star referee, provider, model and keys
carry over. The upgrade does not select Claude, enable another referee or
schedule a scan. Keep best and Undo share decision history with Pictaria
Frame. Enrich and the referee share provider recovery. Check **Settings →
AI Providers** if a connection is paused. Saved keys remain in the private,
unencrypted settings file and its backups.

If a Curate decision, Undo or a Frame action includes photos marked offline
or in the trash, the Server asks Immich whether they are back. With more
than 10 such photos in one action, it refuses the action without asking.
See [Curate decisions](CURATE-DECISIONS.md#sync-and-recovery).

**If you ran a development build**, the preview and stacking lab URLs are
gone. The upgrade keeps committed decisions, pending sync and provider
pauses. It removes the preview triggers and three indexes from the database.
The old preview tables and image vectors stay in place, unused.

The upgrade removes these seven saved settings from development builds.

- Curate — `stackRefereeEnabled`, `stackRefereeScope`, `keeperRefereeEnabled`
  and `embeddingStacks`.
- Enrich — `embeddingsEnabled`, `embeddingsUrl` and `embeddingsModel`.

The Server ignores the corresponding environment variables. You can remove
`CURATE_STACK_REFEREE_ENABLED`, `CURATE_STACK_REFEREE_SCOPE`,
`CURATE_KEEPER_REFEREE_ENABLED`, `CURATE_EMBEDDING_STACKS`,
`ENRICH_EMBEDDINGS_ENABLED`, `IMMICH_ML_URL` and `ENRICH_EMBEDDINGS_MODEL`.
Keep `CURATE_BURST_GROUPING` and your existing `CURATE_REFEREE_*` options.

**Settings → Location Groups** now lets you save up to 500 groups, up from
50. Existing groups carry over automatically. The limit of 500 cities per
group and the rule that each city can belong to only one group still apply.

**Smart Albums** that were refused with "could require … upstream requests"
are tried again at their next scheduled run, or sooner with **Run**. They update
if they need at most 500 searches and reading them stays within 500 requests; an
Immich before 3.1 needs more requests for the same album. The home page and the
Albums page now show which albums are not updating. See
[When an album is not updating](ALBUMS.md#when-an-album-is-not-updating).

Smart Album updates also protect the photos in an album better:

- When Immich refuses new photos, old ones stay in their place. If it refuses
  all of them, nothing is removed.
- When Immich does not answer, Pictaria tries again after 15 minutes, then after
  1, 4, and 12 more hours, before it waits for the next normal update.
- A ranked album of at least 10 photos waits for you when an update would replace
  more than half of it with photos that were already in Immich. Best of and
  filter-only albums are not affected. Choose **Update anyway** if you expect
  the change. See
  [When an album stays unchanged](ALBUMS.md#when-an-album-stays-unchanged).

**Months in Smart Album rules.** A filter-only rule can now be limited to
[months of every year](ALBUMS.md#months-of-every-year), such as every December.
Existing rules don't change. v1.2.7 and earlier don't know months, which matters
if you go back:

- With the snapshot from before the upgrade, the rules made after it are gone.
  Their Immich albums stay as ordinary albums that nothing updates.
- **Don't copy only `smart-albums.json` from v1.3 into an older Server.** It
  drops the months and pauses these rules as **Needs review**. **Run** or
  **Review & enable** there fills the album with photos of the whole year.

**Rollback to v1.2.7 or earlier.** v1.2.7 cannot start on upgraded data,
even with 50 or fewer location groups. Stop the Server and restore the
**complete pre-migration snapshot** as described in [Rolling back](#rolling-back).
Restoring the snapshot discards all work saved in Pictaria since the
upgrade, including Curate decisions, Enrich results, settings changes,
new location groups and new month rules for Smart Albums. Changes already
written to Immich stay there.

## Upgrading to v1.2.7

v1.2.7 makes Smart Albums, Enrich, Curate and Insights work better with
Immich 4. It was tested with
[Immich 4.0.1](IMMICH-COMPATIBILITY.md#immich-40). It also fixes a case in
which the Server could crash or lose recent changes when another program used
its database files.

From **v1.2.6**, **persistent-state contract 15, Enrich schema 12 and settings
version 7 remain unchanged**. The container still runs Node.js 22.24.0.
No Immich or Pictaria Frame upgrade is required. Make a complete backup,
install v1.2.7 and confirm the version in Settings → Server. Upgrades from
v1.0.x or v1.1.0 still run the [v1.2 migrations](#upgrading-to-v120).

What you may notice:

- **A ranked or Best of album can wait for you.** If an update would leave
  fewer than half of the album's photos, Pictaria leaves the album unchanged
  and says why in **Albums → Managed Albums**. This also happens when you
  caused the drop yourself, for example by lowering **Limit**. Choose
  **Update anyway** if you expect the smaller album. See
  [When an album stays unchanged](ALBUMS.md#when-an-album-stays-unchanged).
- **Captions and AI tags are no longer dropped by mistake.** If Immich reports
  a photo as missing only because it is restarting, in maintenance or being
  upgraded, the photo stays queued. Earlier versions could drop it for good. To
  check photos again that were skipped as not found, choose **Retry sync** in
  Enrich for AI tags, or **Write existing captions now** in Settings for
  captions. If Immich cannot be reached at all, a caption still fails after
  five tries. **Write existing captions now** queues it again.
- **Manual backups next to a running Server are safe.** In v1.2.6 and earlier,
  repeated runs of `bin/backup.mjs` could crash a busy Server. If a database
  tool or a second Server used the same data and then closed, a later crash or
  power cut could lose changes the Server had already saved. Still keep the
  Server as the only program that writes to its data. See
  [Backups](BACKUP.md).
- **Curate leaves `ai/*` tags from elsewhere alone.** In v1.2.0 through
  v1.2.6, a Curate decision could remove Immich `ai/*` tags from a photo sent
  straight to Curate without enrichment. Starting with v1.2.7, Curate syncs
  those tags only if this Server has a successful enrichment on record for
  that photo. Upgrading cannot restore tags that earlier versions already
  removed.
- **Send to Curate reaches the rest of a large slice.** Close the slice, open
  it again and send it again to add the next 1,000 photos.
- **Insights shows short pop-up messages**, both confirmations and errors.
  Earlier versions never displayed them.
- **Search engines are asked to stay away.** Every answer carries a `noindex`
  header, and `/robots.txt` answers without a login. This is not access
  control. Still do not
  [expose the Server directly to the internet](../README.md#exposing-beyond-your-lan).

If you also plan to move to Immich 4, do that separately and follow the
[upgrade checklist](IMMICH-COMPATIBILITY.md#before-upgrading-immich). Pause
ranked and Best of albums before rebuilding Smart Search. The new size check
cannot notice every incomplete search.

**Rollback to v1.2.6.** If no other migration occurred, stop the server and
start v1.2.6 with the same data. No restore is needed. v1.2.6 has no size
check: it ignores a waiting album update, and the next scheduled or manual run
applies whatever the search returns. If you go back while Immich is rebuilding
Smart Search, pause ranked and Best of albums first. The other changes above
go back to their earlier behavior too: on v1.2.6, use the automatic backups
instead of `bin/backup.mjs`, and stop the server before another program uses
its data. Rolling back does not undo changes already made in Immich.

## Upgrading to v1.2.6

Insights, slices sent to Enrich or Curate, voice photo answers and voice
searches by month or year now use the local date where each photo was taken.
A photo taken at 19:30 on December 31 in California counts toward December 31
and that year. Photos taken near midnight or New Year can change daily and
yearly counts. Voice searches use the new dates immediately.

From **v1.2.5**, **persistent-state contract 15, Enrich schema 12 and settings
version 7 remain unchanged**. The container still runs Node.js 22.24.0.
No Immich or Pictaria Frame upgrade is required. Make a complete backup,
install v1.2.6 and confirm the version in Settings → Server. Upgrades from
v1.0.x or v1.1.0 still run the [v1.2 migrations](#upgrading-to-v120).

With Immich connected, Insights starts a **one-time rebuild** of the old
snapshot about 30 seconds after the first start, even if the normal refresh
interval is much longer. The previous counts stay visible until the rebuild
finishes. During that time a card and its photo grid can disagree. After the
refresh, open the grid for a day with a photo taken near midnight and check
that it appears on its local date. Restarting the server does not repeat
the rebuild. Normal scheduled refreshes continue.

Pictaria refuses a slice with an impossible date such as February 31. On
Immich versions older than 3.1, photos taken at the same instant can change
order between pages. If a slice read for Send to Enrich or Send to Curate
sees the same photo twice, the server refuses the read with a “Try again”
message. A retry can encounter the same tie. The grid shows the repeated
photo once but may omit another photo. Slices already queued for Enrich
keep their original time windows.

Send to Curate and queued Enrich runs select up to 1,000 photos. The coverage
summary samples up to 5,000. Each read keeps the same page size and reports
truncation only when it finds another eligible photo beyond the limit.

**Ranked and Best of Smart Albums.** Immich 2.x, 3.0.x and 4.0 order text
searches by score alone. Immich 3.1.0 to 3.4.3 break ties by photo ID. If
two photos with equal scores swap places between page requests, Immich can
return one twice and skip the other. Pictaria now drops the repeat, keeps
reading and logs the number dropped once per affected read. The album still
syncs normally. On a complete read, a skipped photo stays out of the album,
even if that means removing an existing member. It can come back only when
Immich returns it.
A repeat within one page or in a filters-only rule still stops the run and
leaves the album unchanged. See the [compatibility guide](IMMICH-COMPATIBILITY.md#immich-40)
for the limited checks on Immich 4.0.0.

**Rollback to v1.2.5.** If no other migration occurred, stop the server
and start v1.2.5 with the same data. No restore is needed. Voice searches
and photo grids immediately select photos by UTC again. Insights keeps the
local counts until its next successful refresh. To start rebuilding the
counts in UTC right away, choose **Refresh** in Insights. On v1.2.5 a
cross-page repeat once again stops a ranked or Best of run before it changes
the album. Rolling back the server does not undo earlier membership changes
in Immich.

## Upgrading to v1.2.5

v1.2.5 moves the container image from Node.js 22.23.5 to
[22.24.0](https://nodejs.org/en/blog/release/v22.24.0), which includes the
[December 2026 Node.js security fixes](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases).
Pictaria Server's own code is unchanged from v1.2.4. No new setting or
data-folder change is needed, and no Immich or Pictaria Frame upgrade is
required.

From **v1.2.4**, this is a runtime-only update: **persistent-state contract 15,
Enrich schema 12, and settings version 7 remain unchanged**. Create a complete
backup, then install the matching v1.2.5 container image. For a bare-Node
installation, switch to the v1.2.5 tag and update Node to 22.24.0 or a later
22.x release; see [Upgrade — bare Node](#upgrade--bare-node). If needed, stop
the server and return to v1.2.4 without restoring data, provided no other
migration occurred; that image runs Node 22.23.5, without these fixes.

v1.2.0 through v1.2.3 installations share the same contracts and can also
update directly; they gain the fixes described in the notes below. Older
v1.0.x and v1.1.0 installations can upgrade directly to v1.2.5. They still
perform the [v1.2 data migrations](#upgrading-to-v120) described below;
rollback to those older versions requires the complete pre-migration snapshot.

After updating, confirm Settings → Server shows v1.2.5, then restart the
container and confirm it stays healthy. With Docker Compose,
`docker compose exec pictaria node --version` prints `v22.24.0`.

## Upgrading to v1.2.4

v1.2.4 names the missing Immich API-key permissions on the home page, so you
can see which permissions to add. Long lists wrap inside the status panel on
a phone. No new setting or data-folder change is needed, and no Immich or
Pictaria Frame upgrade is required.

From **v1.2.3**, this is a code-only update: **persistent-state contract 15,
Enrich schema 12, and settings version 7 remain unchanged**. Create a complete
backup, then install the matching v1.2.4 source or container image. If needed,
stop the server and return to v1.2.3 without a snapshot restore, provided no
other migration occurred. The container still runs Node.js 22.23.5; CI and
publication checks now use that exact version too.

v1.2.0 through v1.2.2 installations share the same contracts and can also
update directly; they gain the fixes described in the notes below. Older
v1.0.x and v1.1.0 installations can upgrade directly to v1.2.4. They still
perform the [v1.2 data migrations](#upgrading-to-v120) described below;
rollback to those older versions requires the complete pre-migration snapshot.

After updating, confirm Settings → Server shows v1.2.4, then restart the
container and confirm it stays healthy. If the home page reports missing
Immich permissions, add the named permissions to the key in Immich. With
Docker Compose, `docker compose exec pictaria node --version` still prints
`v22.23.5`.

## Upgrading to v1.2.3

v1.2.3 moves the container image from Node.js 22.23.2 to 22.23.5, which
includes the October and November 2026 Node.js security fixes. Pictaria
Server's own code is unchanged from v1.2.2. No new setting or data-folder
change is needed, and no Immich or Pictaria Frame upgrade is required.

From **v1.2.2**, this is a runtime-only update: **persistent-state contract 15,
Enrich schema 12, and settings version 7 remain unchanged**. Create a complete
backup, then install the matching v1.2.3 container image. For a bare-Node
installation, switch to the v1.2.3 tag and update Node to 22.23.5 or a later
22.x release; see [Upgrade — bare Node](#upgrade--bare-node). If needed, stop
the server and return to v1.2.2 without restoring data, provided no other
migration occurred; that image runs Node 22.23.2, without these fixes.

v1.2.0 and v1.2.1 installations share the same contracts and can also update
directly; they gain the fixes described in the notes below. Older v1.0.x and
v1.1.0 installations can upgrade directly to v1.2.3. They still perform the
[v1.2 data migrations](#upgrading-to-v120) described below; rollback to those
older versions requires the complete pre-migration snapshot.

After updating, confirm Settings → Server shows v1.2.3, then restart the
container and confirm it stays healthy. With Docker Compose,
`docker compose exec pictaria node --version` prints `v22.23.5`.

## Upgrading to v1.2.2

v1.2.2 fixes startup on Unraid when the data folder is on the user share
(`/mnt/user`, the template's default). Pictaria Server could start once and
then refuse later starts with a false "Persistent-state path collision"
error. No new setting or data-folder change is needed, and no Immich or
Pictaria Frame upgrade is required.

From **v1.2.1**, this is a code-only update: **persistent-state contract 15,
Enrich schema 12, and settings version 7 remain unchanged**. Create a complete
backup, then install the matching v1.2.2 source or container image. If needed,
stop the server and return to v1.2.1 without restoring data, provided no other
migration occurred. On affected Unraid storage, v1.2.1 still has the startup
bug. Switching code does not undo changes already made in Immich.

Older v1.0.x and v1.1.0 installations can upgrade directly to v1.2.2. They
still perform the [v1.2 data migrations](#upgrading-to-v120) described below;
rollback to those older versions requires the complete pre-migration snapshot.

After updating, confirm Settings → Server shows v1.2.2, then restart the
container and confirm it stays healthy without a path-collision error.

## Upgrading to v1.2.1

v1.2.1 fixes Smart Album pagination on Immich before 3.1 and recovery from
incomplete tag-creation responses, including hierarchical tags on Immich 3.2.
It does not require upgrading Immich or Pictaria Frame.

From **v1.2.0**, this is a code-only update: **persistent-state contract 15,
Enrich schema 12, and settings version 7 remain unchanged**. Create a complete
backup, then install the matching v1.2.1 source or container image. If needed,
stop the server and return to v1.2.0 without restoring data, provided no other
migration occurred. Switching code does not undo album, tag, or caption
changes already made in Immich.

Older v1.0.x and v1.1.0 installations can upgrade directly to v1.2.1. They
still perform the [v1.2 data migrations](#upgrading-to-v120) described below;
rollback to those older versions requires the complete pre-migration snapshot.

After updating, run an affected Smart Album and check its membership. For
pending tag writes, use the existing Retry sync action if necessary; another
AI inference run is not required. On older Immich, metadata reads require
`asset.statistics` as well as the existing asset/tag read permissions to
check completeness. See [Immich compatibility](IMMICH-COMPATIBILITY.md).

## Upgrading to v1.2.0

v1.2.0 upgrades persistent-state contract 8 from v1.1.0 to **contract 15**,
with **Enrich schema 12** and **settings version 7**. v1.0.x installations can
also upgrade directly to v1.2.0; installing v1.1.0 first is not required.
Upgrades from earlier v1.2 development builds follow any remaining migrations. The release does
not require a new Immich or Pictaria Frame version.

### Before and after first startup

Create a complete backup using the checklist above. Startup also creates a
complete pre-migration recovery snapshot before changing persistent state.
Retain that snapshot and the previous image/version. Existing enrichment
results, human decisions, queued photo selections, and retained history are
preserved, subject to the configured history limits.

After startup, check:

- **Settings → Enrichment profiles:** existing effective prompts and taxonomy
  seed the initial active profile, **My profile**, once. Verify your
  customization, then edit inference content through profiles. The shared
  live Curate review policy remains separate. Changes to configured prompt
  files do not subsequently rewrite saved profiles.
- **Enrich:** confirm the active profile and provider. Every new execution,
  including Daily Enrich and queued jobs, uses the active revision at start;
  running work and automatic retries retain captured inputs. Earlier v1.2
  preview queue pins are cleared without removing selected photos or history.
- **Immich tag sync:** newly successful enrichments sync AI tags whether or
  not Send to Curate is selected. Ensure the API key has the required tag
  permissions; pending/failed status and retry are on Enrich. Older enriched
  photos are not automatically backfilled.
- **Run history:** defaults retain 100 summaries/Performance entries and logs
  for 100 runs. Settings can retain 100–1,000 summaries and independently
  0–100 logs. Lower limits prune immediately after confirmation; raising a
  limit does not recover deleted records. Photo/request detail is separately
  bounded.

Pictaria reconciles all tags within its **ai/** namespace, including stale or
manually added tags within that prefix. Automatic AI sync preserves human
**frame/** decisions and tags outside **ai/**. Tag-based searches and albums
can now include enriched photos before they have been curated.

### Discovery, history, and processing behavior

The first budgeted library sweep builds a resumable inventory. Later sweeps
fetch changed metadata, including uploads with older capture dates, and use
local SQL to select work. A full metadata reconciliation occurs on the first
sweep after 24 hours and can also follow a burst of stale candidates. This is
expected metadata work, not re-enrichment of the whole library.

Bounded or interrupted discovery retains its checkpoint. An incomplete result
asks for another run instead of claiming the library is caught up. Daily
Enrich keeps its once-per-day attempt policy. See
[library discovery and freshness](ENRICH.md#library-discovery-and-freshness)
for eligibility, timing-boundary and pagination limits.

**Only unenriched** continues to skip every previous success. With it off,
legacy results with unknown configuration inputs may be reprocessed. Legacy
failures no longer count toward the current configuration's failure limit,
so later sweeps may make fresh provider calls for previously stuck photos.
A library sweep sends only its new successful results to Curate; explicitly
targeted selections can still send existing results.

Historical settings and timing are not reconstructed from logs. Saved
configuration and timing records identify new runs; older or expired details
remain explicitly unavailable. On restart, unfinished photo/request timing
records become interrupted while completed measurements remain intact.

### Backup and rollback

Standard complete backups include profiles, configuration snapshots, timing,
inventory/checkpoints, history preferences, and pending AI-tag synchronization.
A restored discovery lease can delay new discovery for up to five minutes.
Changing the Immich URL or API key rebuilds only the inventory, preserving
enrichment history and human decisions.

For rollback, stop the server and restore the **complete pre-upgrade snapshot**
into a clean data directory/volume with the matching older build, following
[Rolling back](#rolling-back). Never run v1.1.0 or an older development build directly
against state already upgraded beyond its supported contract.

Restoring Pictaria state does not undo tags or captions already written to
Immich, or changes made in Immich itself.
