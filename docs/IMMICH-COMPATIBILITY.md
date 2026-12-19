# Immich compatibility

Pictaria Frame and Pictaria Server v1 require **Immich 2.0 or newer**.
Pictaria v1 has been tested with **Immich 2.7.5** and **Immich 3.1.0**.
Other Immich versions may work but are not explicitly validated; consult the
Pictaria release notes before upgrading Immich.

This is a supported-version floor, not an exact allowlist. Pictaria does not
block a newer Immich release merely because it has not been tested yet. Stable
upstream releases are the target; Immich prereleases, forks, and custom builds
are best effort.

## What Pictaria checks

Pictaria Server checks Immich's public server-version endpoint and the API
key's own permission metadata. Its authenticated home-page status distinguishes
among:

- a working connection, including the detected Immich version;
- an API key that Immich rejects;
- a key missing permissions Pictaria needs, naming each missing permission;
- an Immich version below 2.0;
- an endpoint response that does not provide the compatible API contract; and
- a server that cannot be reached.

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

This workaround is confined to Smart Album metadata reads. It does not change
ranked search, Enrich inventory discovery, Insights collection, or Pictaria
Frame's own pagination; those consumers are tracked separately. Insights photo
grids and Send to Enrich slices detect a photo repeated across pages: the grid
shows it once, and slice resolution fails rather than resolve an incomplete
selection. A photo skipped by the reorder is not recovered on those versions.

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

Optional Enrich caption writeback currently uses Immich's deprecated but still
supported `PUT /assets/:id` endpoint. Immich 3.1.0 stages a `PATCH` replacement,
but does not yet include it in the public API contract, and Immich 2.7.5 does
not provide that replacement. Pictaria therefore keeps the established route
while both tested Immich generations are supported and will migrate when the
replacement is published or removal of the old route is scheduled.

This affects only the optional caption-writeback path, which is off by default.
Location-metadata writeback uses a separate, non-deprecated endpoint.
Neither tested Immich generation exposes an ETag, version precondition, or
expected-description field for this asset update. Pictaria therefore reads the
description at the final safe decision point before writing, but cannot make
that read and the upstream update atomic.

## Machine-learning service

Optional Enrich image embeddings are the one feature that talks to Immich's
internal machine-learning container rather than the public API. That service has
no authentication and no compatibility promise, so Pictaria depends on as little
of it as possible:

- `GET /ping`, which answers `pong`.
- `POST /predict` with a multipart `entries` field of
  `{"clip":{"visual":{"modelName":"<model>"}}}` and an `image` file. The
  response is `{"clip":"[…]"}`, the vector serialized as a JSON string (a plain
  array is also accepted).

Immich's own server sends this same request, and it is identical in Immich
2.7.5, 3.1.0, 3.2.2 and `main` (source-checked September 27, 2026). A live
check against Immich **v3.2.0** with `bin/ml-probe.mjs` confirmed it on
September 27, 2026:

- 512-dimension unit vectors from `ViT-B-32__openai`;
- bit-identical repeats;
- about 0.2–0.3 s per synthetic preview over a VPN.

An undecodable image and an unknown model name both return a bare HTTP 500. The
*vectors* can still change between releases: `main` changes CLIP resizing and
cropping, so the same model name produces different embeddings. Pictaria
detects that with a synthetic calibration image and starts a new embedding
space instead of mixing incompatible vectors; see
[Image embeddings](ENRICH.md#image-embeddings). A request-shape change in a
future Immich release shows up as a failed **Test connection** and paused
embeddings, never as a failed enrichment.

The API key's permissions are not involved: the service never sees it. Pictaria
reads photo previews through the normal public API with the existing
`asset.view` permission.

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

## Before upgrading Immich

1. Read the current Pictaria release notes and any compatibility notices.
2. Confirm the current Pictaria Server backup completed successfully.
3. Upgrade Immich using its documented process.
4. Open Pictaria Server's home page and confirm it reports **Immich connected**
   with the expected version.
5. On a Frame, reload its content and confirm photos display.
6. Exercise one read path (Insights or Timeline/Albums) and, if used, one
   requested write path such as Favorite, Never Show, or a Smart Album sync.
7. If something fails, record the Immich and Pictaria versions before changing
   anything else. Restore or roll back using the products' documented
   procedures rather than attempting an unplanned data downgrade.

## Release-validation checklist

When Pictaria explicitly validates another Immich release, record the exact
Immich Server version and the Pictaria Server and Frame versions tested, then
verify:

- Server connection status and least-privilege API-key validation;
- Insights, Enrich image access, Curate, and Smart Albums;
- Frame onboarding, Albums mode, Timeline mode, and metadata loading;
- Frame-to-Server remote and voice commands, including a tag-writing command;
- when image embeddings are in use, Test connection against that release's
  machine-learning service and whether its calibration reuses the existing
  embedding space;
- restart persistence for settings, Smart Albums, and custom wake phrases; and
- backup creation after the upgrade.

Only add a version to the explicitly tested list after this checklist passes.
