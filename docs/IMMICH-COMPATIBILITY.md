# Immich compatibility

Pictaria Server 1.5 is built and tested for **Immich 4 and newer**. The newest
Immich release that Pictaria Server has been tested with is **Immich 4.0.1**.
[Immich 4.0](#immich-40) lists what was checked.

Pictaria Server 1.5 still connects to Immich 2 and 3, but it is no longer
tested on them, so some features may not work there. Earlier Pictaria releases
were tested with Immich 2.7.5 and 3.1.0.

Pictaria Frame requires **Immich 2.0 or newer**. Pictaria Frame v1 has been
tested with **Immich 2.7.5** and **Immich 3.1.0**. Other Immich versions may
work but are not explicitly validated; consult the Pictaria release notes
before upgrading Immich. This is a supported-version floor, not an exact
allowlist.

Pictaria does not block a newer Immich release merely because it has not been
tested yet. Stable upstream releases are the target; Immich prereleases, forks,
and custom builds are best effort.

## What Pictaria checks

Pictaria Server checks Immich's public server-version endpoint and the API
key's own permission metadata. Its authenticated home-page status distinguishes
among:

- a working connection, including the detected Immich version;
- Immich in maintenance mode;
- an API key that Immich rejects;
- a key missing permissions Pictaria needs, naming each missing permission;
- an Immich version below 2.0;
- an endpoint response that does not provide the compatible API contract; and
- a server that cannot be reached.

During maintenance the API key endpoint is missing. In Immich 2.3 and 2.4
the version endpoint is missing too. Only a 404 from one of these checks
prompts Pictaria to ask `/server/config` for `maintenanceMode: true`.
If confirmed, the authenticated `/api/health` response reports
`immich: "maintenance"`. Otherwise the missing endpoint
still counts as an incompatible API. Saving Server settings during maintenance
works, but the key cannot be verified yet. Once Immich is back, allow up to
a minute for the cached result to expire and reload the home page.

An incompatible Immich connection does not prevent Pictaria Server from
starting. This keeps Settings, backups, Activity, and support information
available so the installation can be repaired. Immich-dependent features are
unsupported in this state and may fail until the connection is compatible;
Pictaria Server v1 reports the incompatibility but does not globally stop every
route or background task from attempting to use the configured server.

Pictaria Frame performs the same practical capability check during onboarding
and when connection settings are saved. It identifies rejected keys, missing
read-only permissions, and servers that do not provide the Immich 2.0-era API
contract. The Frame deliberately relies on that capability check instead of
making a second version request.

## API-key permissions

The Frame and Server use separate Immich API keys with different permissions:

- Frame needs only the six read-only permissions listed in its
  [Frame guide](https://pictaria.ai/frame-guide#setup).
- Server needs the permissions listed in
  [Getting started](GETTING-STARTED.md), including the narrowly
  scoped writes used for requested tags, albums, and optional descriptions.

Granting Immich's **All** option works, but grants more access than either
product needs.

### Identifying the key's account

On Immich 4 and later, Server can read a photo through Partner Sharing or
a shared album without being allowed to change it. For library searches,
turn on each sharing partner in the main account's timeline. An album
alone does not add its photos to library searches.

The optional `user.read` permission lets Server ask Immich which account
owns the key. Without it, Server can use an album owned by that account
or check tag access on an available photo. Server keeps only the account
ID in memory and checks again after a restart, key change or address change.
No extra key is needed. Keep the Server and Pictaria Frame keys on the same
account so Frame sees that account's decision tags.

If the key lacks `user.read` and the other checks cannot identify its
account, Enrich and Curate say “Pictaria can't tell
which Immich account its key belongs to. Add the user.read permission to
the key.” This is especially useful for an account with no photos or albums
of its own. Until identification succeeds, Server continues trying writes
with the configured key. It retries identification at most once a minute
while there is work. It checks access again each time and tries another
photo if the previous one is unavailable. If the first check found no
photos to try, Server checks once more after a minute in case the first
write supplied an owner. A connection error alone does not trigger the
permission message.

When you add `user.read` to the same key, the next fresh connection check
from an open page clears the prompt and lets Server check the account
again, even with no queued work. Allow up to a minute for the connection
check and reload the page. Immich 2 and 3 keep the previous queue and
Frame behavior.

### Replacing or rotating an API key

After replacing or rotating the Server's key in Immich, save the new value in
**Pictaria Settings → Server**, with the required permissions, and check the
home page for **Immich connected**. Update any other client using the replaced
key separately; changing the Server's key does not update Frame's own key.

The next Enrich library-discovery run rebuilds its local inventory when the
saved key changes, even if the new key belongs to the same Immich account.
Pictaria treats the server address and key together as the source identity,
because another key may expose a different collection. The first sweep can
therefore take longer. This refresh preserves enrichment history and Curate
decisions and does **not** automatically re-enrich every photo. Use Enrich's
**Retry sync** if pending AI-tag writes still need attention after reconnecting.

## Managed tags and workflows

Pictaria relies on `ai/*` and its specific Curate decision tags. Renaming them
or having another automation write conflicting values can change matching or
sync behavior. See [Tags and Immich automations](ENRICH.md#tags-and-immich-automations)
for naming guidance and an example of a workflow that writes personal tags.

## Smart Album metadata pagination

Immich before 3.1 can reorder equal capture timestamps across metadata-search
pages. Smart Album matching, exclusions, and existing-membership reads use a
legacy compatibility traversal on those versions (and when the version is
unknown). Known stable 3.1+ versions retain ordinary pagination. Network and
permission failures do not serve as version detection.

Legacy reads use complete date windows and an independent count check, with
one bounded retry on a count mismatch. More than 1,000 photos in an indivisible
millisecond interval cannot be verified through that older API; the run leaves
the album unchanged and explains why. Incomplete exclusion or membership reads
also leave the album unchanged. A count check cannot detect every concurrent
library change, such as an equal-count swap. See [Smart Albums](ALBUMS.md) for
partial matching, visibility coverage, and work limits.

This workaround is confined to Smart Album metadata reads. Ranked and Best of
reads handle repeats on their own; see
[Smart Album text-search pagination](#smart-album-text-search-pagination). The
workaround does not change Enrich inventory discovery, Insights collection, or
Pictaria Frame's own pagination; those consumers are tracked separately.
Insights photo grids and Send to Enrich slices detect a photo repeated across
pages: the grid shows it once, and slice resolution fails rather than resolve
an incomplete selection. A photo skipped by the reorder is not recovered on
those versions.

## Smart Album text-search pagination

Immich 2.x, 3.0.x and 4.0 order text-search (smart search) results by score
alone. Immich 3.1.0 to 3.4.3 also order photos with the same score by their ID.
This was source-checked on December 18, 2026, in Immich 2.0.0, 2.7.5, 3.0.0 to
3.0.2, 3.1.0, 3.2.0, 3.3.0, 3.4.3 and 4.0.0.

Without that tie-break, photos with the same score, such as exact copies, can
change places between two page requests when a ranked or Best of read spans
more than one page (1,000 results by default). One photo then comes back on a
later page, and another is never returned. This was reproduced on a disposable
Immich 4.0.0 server; for 2.x and 3.0.x it follows from the source and was not
run live.

Pictaria Server 1.2.6 and later drop the repeat, keep reading, and write one
line to the server log with the number dropped. The photo that was never
returned is missing from that run. It comes back only when Immich returns it,
which may not happen while the tie stays at a page boundary; see
[What a run does](ALBUMS.md#what-a-run-does). Earlier versions stop the run
with "Immich smart search returned repeated asset entries" (ranked) or "Immich
Best of search returned repeated asset entries" (Best of) and leave the album
unchanged.

Smart Albums built from filters alone keep the strict check. From Immich 3.1,
their metadata search orders photos with the same capture time by ID; earlier
versions use the legacy traversal described above.

## Capture dates

Insights, voice answers and voice photo searches use the local date where a
photo was taken. Immich returns the following fields in `search/metadata`,
`search/smart` and `search/random` results. These were source-checked in Immich
2.7.5 and 3.1.0 on December 18, 2026.

- `localDateTime`: the wall-clock time where the photo was taken, written as if
  it were UTC. It is required in Immich's asset response.
- If that value is missing or invalid, Pictaria tries `exifInfo.dateTimeOriginal`
  and then `fileCreatedAt`. Both give the real instant.

Immich's `takenAfter` and `takenBefore` search filters compare `fileCreatedAt`,
the instant. Insights and voice search widen each date range by 14 hours on
both sides and keep only the photos whose own day falls inside the requested
range. See [How time is counted](INSIGHTS.md#how-time-is-counted). Immich
search links opened from Insights pass the instant filter to Immich unchanged.

For example, "show me photos from December 2026" and "show me photos from
2026" can both show a photo taken at 19:30 on December 31 in California.
January 2027 and 2027 searches exclude it. Photos without a time zone keep
their dates. When filtering leaves too few photos, voice search can read
more pages for a place or sample again for a random selection. It counts
each photo once and limits the number of requests to Immich.

## Other compatibility caveat

Optional Enrich caption writeback changes a photo's description with
`PATCH /assets/{id}` on Immich 3.0 and newer, and with `PUT /assets/{id}` on
Immich 2.x. Both take the same request and need the same `asset.update`
permission. Source-checked on December 26, 2026:

| Immich | `PUT /assets/{id}` | `PATCH /assets/{id}` |
| --- | --- | --- |
| 2.0.0, 2.7.5 | Yes | No |
| 3.0.0, 3.4.3 | Yes, published | Yes, but not in the published API specification |
| 4.0.0, 4.0.1 | Yes, but unpublished and marked for removal in Immich 5 | Yes, published |

Pictaria asks Immich for its version before each caption. An Immich upgrade
needs no restart of Pictaria Server.

- If Immich does not give a readable version, Pictaria uses `PUT`, which
  Immich 2, 3 and 4 all serve.
- If `PATCH` is answered with 404 or 405, Pictaria reads the description again
  and then sends the caption once with `PUT`. This can happen behind a reverse
  proxy that does not pass `PATCH` on.
- If both are refused, that counts as one of the caption's five attempts.

Pictaria Server 1.2.7 and earlier always use `PUT`.

This affects only the optional caption-writeback path, which is off by default.
Location-metadata writeback uses a separate, non-deprecated endpoint.
Neither Immich 2.7.5 nor 3.1.0 exposes an ETag, version precondition, or
expected-description field for this asset update. Pictaria therefore reads the
description at the final safe decision point before writing, but cannot make
that read and the upstream update atomic.

## Recognition resets and saved person filters

Immich 3.2's normal person migration preserves existing person IDs. Simply
upgrading Immich does not require resetting recognition to keep using Pictaria.
The optional reset for shared recognition groups is a separate operation:
the [Immich 3.2 notes](https://github.com/immich-app/immich/releases/tag/v3.2.0)
explain that applying group recognition retroactively requires a reset for
all users in the group. Names and birth dates for machine-recognized people
are lost, and recognition results can change.

If you deliberately reset recognition, back up Immich first and wait for its
recognition jobs to finish. Recheck saved person selections in Smart Albums
before resuming their schedules; replace selections that no longer identify
the intended person. Refresh Insights to update cached people data, and
recheck person-based selections in Frame where used. A cache refresh does not
repair a saved filter pointing at an obsolete person ID. Pictaria's backup
does not restore Immich's recognition data.

## Immich 4.0

Planning an upgrade? Start with [Upgrading to Immich 4](#upgrading-to-immich-4)
and the [upgrade checklist](#before-upgrading-immich).

Pictaria Server works with Immich 4.0.0, with the change to ranked and Best of
Smart Albums described below. Pictaria Server 1.2.7, 1.3, 1.4 and 1.5 were
also tested with Immich 4.0.1. The full [release-validation checklist](#release-validation-checklist),
which includes Pictaria Frame, has not been run on either.

The January 1, 2027 checks for Pictaria Server 1.5 used a disposable
Immich 4.0.1 server, generated photos and made-up AI answers.

- Upgrading from 1.4.0 with saved Enrich results, Curate decisions, a Smart
  Album and two configured AI providers.
- Library sweeps at one and four AI requests at once, AI tags and caption
  writeback to Immich.
- Photo counts after a rate limit, a rejected key, a timeout, Cancel and a
  restart, and retries of refused and interrupted photos.
- Returning to 1.4.0 by restoring the snapshot taken before the upgrade.

Separate trials with cloud AI providers used preview images at 1, 4, 8 and
16 requests at once. They covered a rate limit, retries, Cancel and a
restart. These checks did not cover a local model server, very large
originals or Pictaria Frame on a device.

What was checked with Pictaria Server 1.3, on December 26 and 27, 2026. Both
passes used a release candidate, Immich 4.0.1 and an API key with exactly the 15
permissions listed in [Getting started](GETTING-STARTED.md).

On a real photo library:

- The upgrade from 1.2.7, all menu pages, **Back up now** and a restart.
- Enrich with Claude (Haiku 5.5), including its AI tags in Immich, and Enrich
  with Venice.
- Caption writeback leaving existing descriptions unchanged.
- Curate decisions, **Keep best** and **Undo**. The tags in Immich matched the
  decisions.
- The AI referee with Claude and with Venice.
- Smart Albums: one from before the upgrade, and new ones with one tag and 17
  cities, with one person, and limited to one month of every year.
- Month and trip grids in Insights, and **Send to Curate** from Insights.
- The voice answers "Interesting" and "Tell me" with Claude, as requests to the
  Server.

On a disposable server with 60 generated photos and made-up AI answers:

- AI tags and caption writeback.
- Curate decisions, **Keep best** and **Undo**, and **Send to Curate** from
  Enrich.
- The requests Pictaria Frame sends for Favorite and Never show, without a
  device.
- Ranked and filter-only Smart Albums, a held update with **Update anyway**, and
  an album limited to one month of every year.
- Month and trip grids in Insights.
- Going back to 1.2.7 from the snapshot made before the upgrade.

Not covered:

- On a real library: writing a caption to Immich, ranked Smart Albums, the
  requests from Pictaria Frame, and going back to 1.2.7.
- Anywhere: Best of Smart Albums, a real Smart Search rebuild, other real AI
  providers, other voice commands, and Pictaria Frame on a device.

What was checked with Pictaria Server 1.2.7, on December 25, 2026:

- A disposable Immich 4.0.1 server with about 3,800 generated photos and no
  real library. It covered the connection status and API-key permissions,
  Enrich, caption writeback, Curate decisions, **Send to Curate**, Insights,
  and ranked, Best of and filter-only Smart Albums, both during a Smart Search
  rebuild and after it.
- Captions and AI tags that were waiting while Immich was in maintenance mode
  or stopped. Pictaria Server wrote them after Immich was back.
- Upgrading the same Pictaria data from 1.2.6 to 1.2.7, restarting, creating a
  backup, and going back to 1.2.6.
- Not covered: larger libraries, faces and people, voice commands, restoring a
  backup, and Pictaria Frame on a device.

What was checked with Immich 4.0.0, on December 18, 2026:

- Immich's 4.0.0 source code and API specification, compared with 3.4.3, for
  each Immich call Pictaria Server makes.
- A disposable Immich 4.0.0 server with 16 generated photos and no real
  library, connected to Pictaria Server 1.2.5 and to a development build. It
  covered the home-page connection status and API-key permissions, Enrich,
  caption writeback, metadata and ranked Smart Albums, Insights, and voice
  searches by month and year.
- Not covered: libraries larger than 1,000 photos, upgrading an existing
  Immich in place, faces and people, backup and restore, and Pictaria Frame
  on a device.

**Ranked and Best of Smart Albums.** Like Immich 2.x and 3.0.x, Immich 4.0
orders text-search results by score alone, without the ID tie-break of Immich
3.1.0 to 3.4.3. A ranked or Best of read that spans more than one page can then
see a photo repeated on a later page. Pictaria Server 1.2.6 and later drop the
repeat; see
[Smart Album text-search pagination](#smart-album-text-search-pagination).
Metadata search in Immich 4.0 keeps its ID tie-break, so Smart Albums built
from filters alone are not affected.

**Caption writeback** keeps working. Pictaria Server 1.2.7 and earlier use
`PUT /assets/{id}`, which Immich 4.0 still serves but marks for removal in
Immich 5. Later versions use `PATCH`. See
[Other compatibility caveat](#other-compatibility-caveat).

**Numbered search pages.** Immich deprecates the `page` field of its search
requests in favor of a cursor. Immich 4.0 still accepts it, and Pictaria Server
still uses it. No removal date has been announced.

### Upgrading to Immich 4

For a move to 4.x, choose [Immich 4.0.1](https://github.com/immich-app/immich/releases/tag/v4.0.1)
or a later patch. Pictaria Server talks to Immich through its API. Changing
Postgres needs no change in Pictaria. **Postgres 19 is optional.** Check
the [extension versions Immich 4.0.1 accepts](https://github.com/immich-app/immich/blob/v4.0.1/server/src/constants.ts#L25-L26)
for VectorChord or pgvector. With an incompatible extension or only
`pgvecto.rs`, Immich can restart repeatedly and Pictaria reports
**Immich unreachable**.
[Check the database before upgrading](#one-time-steps-for-immich-4).

On December 25, 2026, separate checks upgraded small libraries of generated
photos from Immich 2.7.5 and 3.4.3 to 4.0.1 in place. Photo IDs, albums, tags
and API keys survived the move from Postgres 14 to 19. Immich 4.0.1 also ran
on Postgres 14 with VectorChord 0.4.3. While the database was offline, Smart
Album runs failed without changing the albums. The next attempt was a full
interval later (seven days by default). From Pictaria Server 1.3, the
[first new try](ALBUMS.md#when-an-album-is-not-updating) comes after 15 minutes.

### Rebuilding Smart Search

**Pause ranked and Best of albums before running Smart Search → All or
changing Immich's search model.** Either can clear Immich's search data.
After a [model change](https://docs.immich.app/features/searching/), start
**Smart Search → All** in Immich's Jobs page to process existing photos.
Until that finishes, text searches can succeed with no matches or only
some of them. Filter-only albums do not use Smart Search.

Starting with Pictaria Server 1.2.7, manual and scheduled updates leave a
ranked or Best of album unchanged if the result would be empty or smaller
than half its current size. A 120-photo album can update to 60 photos, but
an update to 40 waits. **Managed Albums** explains why. **Update anyway**
approves one nonempty selection. Use it only if you expect that drop.

From Pictaria Server 1.3, a ranked album of at least 10 photos also waits when
an update would replace more than half of it with photos that were already in
Immich. Best of albums do not have this second check.

A held update leaves even newly excluded photos in the Immich album.
Pictaria Frame still enforces `frame/never-show` independently.
See [what a Smart Album run does](ALBUMS.md#what-a-run-does).

The [recommended API key](#api-key-permissions) cannot read Immich's
administrative queue, so Pictaria cannot wait for a rebuild automatically.
A partly rebuilt search can still replace up to half of a ranked album, or more
of a Best of album. Keep these rules paused until the whole library is searchable.

## Before upgrading Immich

Moving from Immich 2 or 3 to Immich 4? Follow the
[one-time steps for Immich 4](#one-time-steps-for-immich-4). They include the
database checks. For any other Immich upgrade, use this short checklist.

### Checklist for any Immich upgrade

1. Read [Immich's release notes](https://github.com/immich-app/immich/releases)
   and the [Pictaria release notes](../CHANGELOG.md). Note any database change
   Immich asks for.
2. [Back up Immich's database and photo files](https://docs.immich.app/administration/backup-and-restore/).
   Confirm that [Pictaria Server's backup](BACKUP.md) completed too.
3. If you will change Immich's search model or run **Smart Search → All**, pause
   your ranked and Best of albums first. Wait until the whole library is
   searchable again before you run or resume them. See
   [Rebuilding Smart Search](#rebuilding-smart-search).
4. Upgrade Immich using its documented process, including any database change
   you noted. Do not upgrade Pictaria Server on the same day. **Immich
   unreachable** is expected while Immich is down.
5. Once Immich is back, reload Pictaria Server's home page. If it still shows
   the old status, wait a minute and reload again. Check for **Immich
   connected**, the expected version and no missing permissions.
6. Reload content on Pictaria Frame and confirm that photos display.
7. In Insights, choose **Photos** and confirm that the photos load. If you use
   them, also check a write such as Favorite or a Smart Album run.
8. If anything fails, record the Immich and Pictaria versions before changing
   anything else. Use the products' documented recovery procedures.

### One-time steps for Immich 4

You need these steps once, when you move from Immich 2 or 3 to Immich 4. Later
Immich 4 updates do not need them unless Immich's release notes say so. If you
stay on Postgres 14 for now, come back for the Postgres 19 steps when you change
it.

Read the Pictaria release notes and [Immich's v4 migration guide](https://immich.app/blog/v4-migration).
The database steps below cover Immich's default Docker Compose installation.
For an external database, see [Immich's standalone Postgres instructions](https://docs.immich.app/administration/postgres-standalone/).

#### Prepare

1. [Back up Immich's database and photo files](https://docs.immich.app/administration/backup-and-restore/).
   Confirm that [Pictaria Server's backup](BACKUP.md) completed too.
2. In **Albums → Managed Albums**, choose **Pause** on each enabled ranked
   or Best of rule. Note which ones you paused. Let pending caption and AI
   tag writes finish, especially before maintenance mode. To pause automatic
   writes, turn off **Enable AI enrichment** in Settings.
3. Check Postgres and its extensions. Substitute your container, user and
   database names if you changed the defaults.

   ```sh
   docker exec immich_postgres psql -U postgres -d immich -c "SHOW server_version;"
   docker exec immich_postgres psql -U postgres -d immich -c "SELECT extname, extversion FROM pg_extension WHERE extname IN ('vchord', 'vector', 'vectors');"
   ```

Check which extension Immich uses. The query lists installed extensions,
and VectorChord itself uses pgvector. If you set
[`DB_VECTOR_EXTENSION`](https://docs.immich.app/install/environment-variables/),
check that setting too. By default Immich 4.0.1 prefers VectorChord when
available.

| Extension Immich uses | Before starting Immich 4.0.1 |
| --- | --- |
| VectorChord (`vchord`) 0.4 or later, below 2 | You can keep your current database image. |
| VectorChord outside that range | Switch to an image with a compatible VectorChord version before or during the upgrade. |
| pgvector directly, for example `DB_VECTOR_EXTENSION=pgvector` | Check that `vector` is 0.7 or later, below 2. You can keep using pgvector without installing VectorChord. |
| `pgvecto.rs` (`vectors`) | Migrate first. Follow the steps below. |
| No matching extension or unsure which is active | Check your database configuration before proceeding. |

**Migrating from `pgvecto.rs`.** On Immich 2.7.5 with Postgres 14 and
`pgvecto.rs` 0.2.0, stop Immich and Postgres, switch the database image to
`ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0`, then start
**Immich 2.7.5 once** with that image. Starting 4.0.1 directly on the new
image failed in the upgrade check. Follow [Immich's VectorChord migration
instructions](https://docs.immich.app/install/upgrading/) for the Compose
changes and to match the image to other Postgres and `pgvecto.rs` versions.

After that first start, check a text search and **run the extension query
again**. An older Immich can search successfully with VectorChord 0.3.
If `vchord` is missing, check the migration before proceeding. For this
route, the image you use to start Immich 4.0.1 must provide VectorChord
0.4 or later, below 2. If the migration left you on 0.3, switch images
as described in the table.

#### Upgrade

1. Stop Immich and Postgres. Select Immich 4.0.1 or a later patch and the
   database image you identified above.
2. **If moving to Postgres 19**, allow space for a second copy of the database.
   Use `ghcr.io/immich-app/postgres:19-vectorchord1.5.0-upgrade` for the first
   start. The plain 19 image cannot upgrade a Postgres 14 folder.
3. Start the services. For a major Postgres upgrade, watch the database log
   for `Major upgrade 14 -> 19 complete` (with your previous version in place
   of 14), then the Immich server log for `Reindexed clip_index` and
   `Reindexed face_index`. Wait for the Immich web page to open.
   **Immich unreachable** is expected during the outage. If the wrong database
   image caused repeated restarts, restart the Immich server container after
   correcting the image to avoid Docker's retry delay.

#### Check before resuming

1. Once Immich is back, reload Pictaria Server's home page. If it still shows
   the old status, wait a minute and reload again. Check for **Immich
   connected**, the expected version and no missing permissions. In Immich,
   open a few photos and check a familiar text search.
2. If rebuilding Smart Search, wait for the queue in Immich to finish and
   check the results again. After a move from 2.x, some top matches can
   change. In **Albums → Create Filtered Album**, enter an existing rule's
   search, filters, Best of setting and limit. Choose **Preview**. If the results look right,
   choose **Enable** on just the rules you paused. Use **Run** to update
   now if a scheduled run failed during the outage.
3. Restore any enrichment setting you changed. Check for failed caption or
   tag writes and retry failed captions if needed.
4. Reload content on Pictaria Frame and confirm that photos display. If an
   album was empty and has refilled, check each Frame using it. Choose
   **Retry** or reload if it shows an error or stays on one photo.
5. In Insights, choose **Photos** and confirm that the photos load. If you use
   them, also check a write such as Favorite or a Smart Album run. If you moved
   to Postgres 19, keep the old database folder
   (for example `14.bak`) until you have verified the upgrade. You can then
   switch to the same image without the `-upgrade` suffix.
6. If anything fails, record the Immich and Pictaria versions before changing
   anything else. Use the products' documented recovery procedures.

## Release-validation checklist

When Pictaria explicitly validates another Immich release, record the exact
Immich Server version and the Pictaria Server and Frame versions tested, then
verify:

- Server connection status and least-privilege API-key validation;
- Insights, Enrich image access, Curate, and Smart Albums;
- Frame onboarding, Albums mode, Timeline mode, and metadata loading;
- Frame-to-Server remote and voice commands, including a tag-writing command;
- restart persistence for settings, Smart Albums, and custom wake phrases; and
- backup creation after the upgrade.

Only add a version to Pictaria Frame's tested versions after this checklist
passes. For Pictaria Server, name the newest Immich release it was tested with,
and list what was checked and what was not.
