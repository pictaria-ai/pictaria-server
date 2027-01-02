# Changelog

All notable changes to Pictaria Server are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## Unreleased

### Fixed

- Answers longer than 500 characters were not spoken at all. Server now
  speaks them up to the last full sentence that fits in 500 characters.
  The text on screen stays complete. Activity marks shortened answers and
  shows refused speech requests as failed (PIC-631).

## 1.5.1 - 2027-01-01

### Changed

- OpenAI speech is always WAV. `OPENAI_TTS_FORMAT` no longer has an effect
  (PIC-620).
- For OpenAI speech, Pictaria uses `coral` in place of `fable`, `nova` and
  `onyx`. Speeds above 1.5 count as 1.5. Your saved settings stay the same.
  The health response shows the model and voice Server uses (PIC-620).
- Settings → Voice TTS explains how to see answers as text in Pictaria Frame
  if you choose **None** (PIC-620).
- When OpenAI can't speak an answer, Server gives a short reason, and stops
  waiting after 25 seconds. A rejected OpenAI key no longer makes the speech
  test in Settings ask for the Pictaria password (PIC-620).
- For OpenAI speech failures, Server returns HTTP 502 or, for a timeout,
  HTTP 504 (PIC-620).

### Fixed

- Spoken answers with OpenAI keep working after OpenAI shuts down its earlier
  speech models on January 6, 2027. Server now uses `gpt-realtime-2.1-mini`,
  also when an earlier model is saved. It needs a paid OpenAI account and can
  sometimes change a word (PIC-620).

## 1.5.0 - 2027-01-01

### Added

- **Enrich can send several photos at once.** Each AI provider has its own
  number, **AI requests at once**, under Settings → AI Providers. It goes from
  1 to 16 and is 1 until you change it, which works exactly as before. Curate
  and voice do not use it. See
  [Sending several photos at once](docs/ENRICH.md#sending-several-photos-at-once)
  (PIC-506).
- Above 1, the Enrich page shows how many AI requests are in progress. If a
  provider refuses a request, the run stops and the page says why (PIC-506).
- Above 1, the first photo goes alone. A timeout or a failed connection also
  stops the run. Finished photos are kept. **View run settings** and **View
  details** show the limit for that run (PIC-506).
- With very large images, Enrich may send fewer photos at once. Connection
  checks wait for open requests to finish. If a provider rejects a key and
  asks you to wait, Settings shows when you can verify that key again
  (PIC-506).

### Fixed

- Enrich keeps photo counts when a run stops with an error. It shows saved
  results and counts refused or interrupted photos separately from failures,
  including after Cancel or a restart. Short AI connection waits now show
  seconds (PIC-615, PIC-614).
- When Enrich knows how many photos were not started, it shows that count
  too. The retry button says **Retry N photos** when it includes refused or
  interrupted photos (PIC-615, PIC-614).

### Upgrade

- Settings move from version 12 to 13 and saved state from version 30 to 31.
  The Enrich database stays at schema 24. To return to 1.4.0,
  [restore the complete pre-migration snapshot](docs/UPGRADING.md#upgrading-to-v150).
  This discards later Pictaria changes, including decisions (PIC-506).

## 1.4.0 - 2026-12-31

### Changed

- On Immich 4 and later, Pictaria Server learns which photos belong to
  another account. Their AI tags, captions and Curate decisions wait
  separately, leaving the main account's work free to continue. Enrich and
  Curate show how much is waiting. The optional `user.read` permission can
  help Server identify its account (PIC-600).
- On Immich 4 and later, Settings shows waiting captions separately from
  failed ones. If Server can't identify its account, Enrich, Settings and
  Curate can suggest adding `user.read` to the key (PIC-600).
- On Immich 4 and later, Server skips photos it knows belong to another
  account when saving location labels to Immich (PIC-600).
- On Immich 4 and later, Favorite and Never show in Pictaria Frame save
  decisions about other accounts’ photos in Pictaria and explain why they
  haven't reached Immich. The photo can still appear in Frame (PIC-600).

### Upgrade

- The Enrich database moves from schema 23 to 24 and saved state from
  version 29 to 30. Settings stay at version 12. To return to 1.3.1,
  [restore the complete pre-migration snapshot](docs/UPGRADING.md#upgrading-to-v140).
  This discards later Pictaria changes, including decisions (PIC-600).
- The first Daily Enrich or Library sweep after the upgrade reads the whole
  library list once to learn who owns each photo. Failed AI tags and captions
  for another account's photos then show as waiting. Reading the list does
  not analyze any photo again (PIC-604).

## 1.3.1 - 2026-12-27

### Runtime and security

- Startup and backup messages about malformed settings, Smart Album, inventory
  or backup record files name the file and, when known, the line and column.
  They no longer quote what is in the file (PIC-588).
- Error messages now also hide a configured key or password that contains
  spaces, line breaks or other control characters (PIC-588).
- The startup message about an invalid `TRUSTED_PROXY_IPS` or
  `BROWSER_ALLOWED_HOSTS` entry gives the position of the entry in the list
  instead of its value (PIC-588).

## 1.3.0 - 2026-12-27

### Runtime and security

- Move the container to Node 24.24.0 LTS, pinned to the official multi-platform
  image index digest, and run CI and release validation on the exact Node
  version recorded in `.node-version`. This picks up
  [Node.js 24.24.0](https://nodejs.org/en/blog/release/v24.24.0), part of the
  [December 2026 security releases](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases),
  including earlier October and November fixes. Bare Node installations should
  use Node 24.24.0 or later 24.x. Node 22 installations need 22.24.0 or later
  22.x and must migrate before that line's April 30, 2027 end-of-life;
  Node 23 and 25 are already end-of-life. This runtime change alone does not
  change Pictaria's persistent-state contracts or database schemas.

- The container image installs the security fixes Alpine has published since the
  pinned Node image was built (PIC-551). Building from source now also needs
  Alpine's package server.

- An image built from source starts whatever the file permissions of the checkout,
  including one made with umask 077 (PIC-560).

### Changed

- The Settings gear now opens the matching section from Curate, Enrich,
  Enrich performance and Insights. From Frame Metrics and Remote it opens
  Devices.

- Caption writeback now uses `PATCH /assets/{id}` on Immich 3.0 and newer
  (PIC-495). Immich marks the older `PUT` for removal in Immich 5. Immich 2.x
  has no `PATCH` and still gets `PUT`, and so does an Immich whose version
  cannot be read. See
  [Immich compatibility](docs/IMMICH-COMPATIBILITY.md#other-compatibility-caveat).
- Caption writeback pauses without using up any of a caption's five attempts
  when Immich is unavailable, rejects the API key, denies access or asks
  Pictaria to slow down (PIC-538).
- When creating an album without a description, Pictaria leaves the description
  out of the request to Immich (PIC-496).
- A Smart Album update no longer removes old photos when Immich refuses the new
  ones (PIC-553). One old photo stays for each refused one. If Immich refuses all
  of them, nothing is removed and the album shows as not updating. Before, such
  an update could shrink or empty the album and still count as a success.
- A Smart Album update that Immich does not answer is tried again after
  15 minutes, then after 1, 4 and 12 more hours, instead of only at the next
  normal update (PIC-537). Meanwhile the album says **Waiting for Immich**.
- A ranked Smart Album of at least 10 photos stays unchanged when an update would
  replace more than half of it with photos that were already in Immich, as a
  Smart Search rebuild can do (PIC-552). **Update anyway** applies the change once.
  See [When an album stays unchanged](docs/ALBUMS.md#when-an-album-stays-unchanged).
- Smart Albums built from filters can be limited to months of every year, for
  example every December or every summer (PIC-566). See
  [Months of every year](docs/ALBUMS.md#months-of-every-year). The idea came from
  a tester's own version.
- The documentation now says that Pictaria Server 1.3 is built and tested for
  Immich 4 and newer (PIC-561). It still connects to Immich 2 and 3, but it is no
  longer tested on them. The compatibility guide has a short
  [checklist for any Immich upgrade](docs/IMMICH-COMPATIBILITY.md#before-upgrading-immich)
  (PIC-546).

- Home and Settings explain when Immich is in maintenance mode (PIC-540).
- Late Insights replies no longer mark a different grid as sent or open photos after a card closes (PIC-543).
- Insights keeps incomplete Send to Curate results visible until dismissed and suggests a smaller slice if nothing was added (PIC-547).
- Insights opens month and trip grids next to a busy day with fewer searches on Immich 4.x (PIC-544).

- Raise the limit in Settings → Location Groups from 50 to 500 (PIC-559).
  Older Servers refuse settings with more than 50 groups. See the
  [v1.3 rollback instructions](docs/UPGRADING.md#upgrading-to-v130).

- Add Claude (Anthropic) for Enrich, the Curate referee and voice answers (PIC-448).
  Configure a workspace-scoped Claude Console API key with API billing under
  Settings → AI Providers. Claude defaults to Haiku 5.5; the model remains
  editable. Speech keeps its existing providers. Claude uses structured
  outputs with local schema validation, records refusals and truncation, and participates in shared AI
  connection recovery. Oversized originals fall back to smaller renditions;
  errors about individual images do not pause the shared connection.
  [Claude setup and limits](docs/ENRICH.md#claude-anthropic) explains the requirements.

- Keep Curate at `/curate.html` with its existing Stacks and optional gold-star
  referee. Server 1.3 removes the development preview, stacking lab, background
  grouping, extra referee settings and optional image embeddings (PIC-562).
  The upgrade preserves your existing referee choices. No new AI work is enabled.
  Restore the complete pre-migration snapshot to roll back. See
  [Upgrading to v1.3](docs/UPGRADING.md#upgrading-to-v130).

- Connected shared AI failure protection to server-managed Enrich and the
  existing Curate referee. Shared failures stop repeated queue-wide requests;
  temporary failures get one initial delayed recovery attempt, then a
  15-minute cooldown (or longer Retry-After) between eligible real requests.
  Temporary overload or interrupted recovery no longer disables future scheduled
  Enrich runs; cooldown expiry never restarts a stopped run or sends a probe.
  Provider waits longer than five minutes end the current run and retain its queue,
  while honoring the full deadline. Settings and Enrich display that deadline in
  the browser's local timezone and use a neutral Not configured label.
  The existing Curate referee status also explains when the next eligible
  request can check recovery after a cooldown.
  Settings → AI Providers shows connection status and
  offers an explicit synthetic-image verification call. Startup recovers
  interrupted work only after claiming
  exclusive database ownership.

- Shared AI scheduling gives Enrich up to ten calls or five
  minutes, then one waiting Curate call. Active requests finish before switching,
  retry waits release the service, and independent services can run concurrently.
  The Curate referee still waits for Enrich to finish, avoiding extra
  paid judgments on partially enriched stacks.

- Password prompts reliably appear even when a page receives an immediate
  authentication response during startup. The shared gate now loads before
  page callers and builds its dialog only when needed, including early calls
  before the page body exists.
- Curate's existing AI referee stops preparing new work when Stacks, the
  referee or Enrich is disabled, when paused, or during shutdown. It rechecks
  those controls between photo downloads and before submitting to the provider;
  already-submitted calls may finish. The current prompt and model choices
  are preserved.

- Keep best now saves the keeper and the rest of the Stack in one step.
  Undo restores the affected tags together unless a later human decision
  changed a member. A repeated Undo request returns its original receipt.
- Curate and Pictaria Frame Favorite/Hide now share durable decision-tag intent. Delayed
  retries respect newer choices, and failed Frame writes remain recoverable.
  Frame replies after the remote mutation while verification/repair continues in
  the background. Decision verification releases the shared write lane during its
  settle delays, so consecutive Frame actions can proceed. Overlapping Frame
  actions on one photo apply the latest choice for each tag. Stale verification
  cannot repair over newer human decisions or AI tags. Unavailable photos become
  individually retryable failed jobs, allowing healthy photos from the same
  decision to finish synchronizing. If a saved trash or offline flag would
  block a decision, the Server rechecks just those photos in Immich so a
  restored photo can be reviewed again. Sync retries use their usual read.
  Pending jobs adopt the latest local choices at upgrade. See
  [Curate decisions](docs/CURATE-DECISIONS.md) for API, ownership and rollback details.

### Fixed

- Smart Albums with many people, tags, cities or countries are no longer refused
  although they need only a few Immich requests (PIC-558). The check before an
  update multiplied every search by the most pages it could return, 25 by default,
  and counted one exclusion tag twice. A rule with one tag, 17 cities and the
  default exclusion was counted as 501 requests when an update needs about 21. Now:
  - the check counts searches, up to 500, and that rule counts as 20. Preview,
    create and update use the same count. Before, an album could be created and
    then be refused on every update;
  - the limits while reading are unchanged: 500 requests, 5 minutes and 500,000
    photos. An album that reaches one stops before anything is changed;
  - an album that isn't updating says so in its row, with the date of the last
    successful update and the reason. A line above the list names all of them, and
    the Albums card on the home page counts them, including albums that a size
    check left unchanged.

  Stored rules don't change. A refused album is tried again at its next scheduled
  run, or sooner with **Run**, and updates if it stays within these limits. See
  [How large a rule can be](docs/ALBUMS.md#how-large-a-rule-can-be).

- Immich metadata ingestion now clears cached thumbnail and duplicate-group
  fields when Immich explicitly returns `null`, preventing stale grouping evidence.
  Fields absent from a partial response still preserve their cached values.

- When Immich refuses to change the AI tags of one photo, the other photos in
  the same batch no longer lose a sync attempt or miss their tags (PIC-548).

- After a Curate decision on an enriched photo, an old AI tag sometimes stayed
  in Immich. Curate now checks for it and removes it before the decision
  counts as synced (PIC-557).

## 1.2.7 - 2026-12-26

This patch makes Smart Albums, Enrich, Curate and Insights work better with
Immich 4. It was tested with Immich 4.0.1. See
[Immich 4.0](docs/IMMICH-COMPATIBILITY.md#immich-40) for what that covered.
It also fixes a case in which the Server could crash or lose recent changes
when another program used its database files.

### Fixed

- Ranked and Best of Smart Albums now stay unchanged when an update would
  leave fewer than half their photos. Managed Albums explains why. You can
  approve a smaller, nonempty result once with **Update anyway**. Filter-only
  albums still update as before (PIC-534). See
  [When an album stays unchanged](docs/ALBUMS.md#when-an-album-stays-unchanged).

- Curate decisions now preserve Immich `ai/*` tags on photos with no
  successful enrichment on this Server. On enriched photos, Curate still
  removes stale `ai/*` tags even when the saved list is empty (PIC-457).

- Captions and AI tags no longer get lost when Immich reports a photo as
  missing only because it is restarting, in maintenance or being upgraded
  (PIC-535). The Server now believes such an answer only while Immich otherwise
  answers normally. Until then the photo stays queued and does not use up an
  attempt. For a photo that really is gone, Immich answers "Not found or no
  asset.read access". That photo is now skipped, as long as Immich still lists
  at least one other photo, instead of being tried five times and reported as
  failed. **Retry sync** in Enrich (AI tags) and
  **Write existing captions now** in Settings (captions) now also check photos
  again that were skipped as not found, including those skipped by earlier
  versions. Photos with your own description stay untouched.

- Sending a slice of more than 1,000 photos to Curate again now continues with
  the photos that are not on the review list yet (PIC-492). Each send still adds
  up to 1,000. Before, every send picked the same first 1,000, so the rest could
  not be reached although the message said "send again for the rest". That
  message no longer appears once every photo of the slice is on the list.

- A day grid in Insights no longer waits for a busy neighbouring day (PIC-489).
  Since 1.2.6 a grid also reads the photos close to its day and drops those
  that belong to the day before or after. Next to a day with 2,000 photos, that
  took about 20 Immich calls before the first photo appeared (east of UTC) or
  before the last **Load more** finished (west of UTC). It now takes two or
  three. The photos a grid shows and their order are unchanged, and nothing new
  is stored.

- Insights now shows its short pop-up messages, with the Server's own
  explanation when something fails (PIC-488). The page prepared these messages
  but never made them visible, including the ones that confirm an action such
  as **Send to Curate**. The text for a failed request was also only "Request
  failed: 400", without the reason the Server had sent. It now says, for
  example, "Could not load photos: At least one valid slice filter is
  required." An answer without a reason, such as a gateway's error page, still
  reads "Request failed: 502".

- Keep SQLite locks while Pictaria Server checks file permissions and backs
  up live databases (PIC-555). Repeated manual backups could crash a busy
  Server. If another program opened and closed a database read-write, a
  later abrupt shutdown could lose changes the Server had already saved.
  A second Server started on the same data had the same effect. **Until you
  upgrade from v1.2.6 or earlier**, use the automatic backups or **Settings →
  Backups → Back up now** instead of `bin/backup.mjs`, and stop the Server
  before another program or a second Server uses its data.

### Security

- Pictaria Server now asks search engines not to index it (PIC-525). Every
  answer carries `X-Robots-Tag: noindex, nofollow`, and `/robots.txt` disallows
  everything and needs no login. A Server that someone made reachable from the
  internet could previously turn up in search results like any website; now that
  is less likely, though a search engine may still list a bare address that
  other sites link to. This does not restrict access: a Server still should not
  be [exposed directly to the internet](README.md#exposing-beyond-your-lan).

### Documentation

- The new [Immich 4.0.1 upgrade checklist](docs/IMMICH-COMPATIBILITY.md#before-upgrading-immich)
  in the compatibility guide explains how to check VectorChord, when to use the
  Postgres upgrade image, and why to pause ranked and Best of Smart Albums before
  rebuilding Smart Search (PIC-494).

- The notes on the reserved `STT_PROVIDER` setting no longer say that
  speech-to-text runs on-device in Pictaria Frame (PIC-470). Frame uses the
  speech-recognition service configured on its Android device, and that service
  may process audio on the provider's servers. Pictaria Server does not receive
  the recording. Nothing about how voice commands work has changed.

### Upgrade notes

- No new setting and no persisted-state migration from v1.2.6: persistent-state
  contract 15, Enrich schema 12 and settings version 7 are unchanged. Node.js
  stays at 22.24.0. No Immich or Pictaria Frame upgrade is required.
- Returning to v1.2.6 needs no restore. See
  [Upgrading to v1.2.7](docs/UPGRADING.md#upgrading-to-v127) for what changes
  back.

## 1.2.6 - 2026-12-18

### Fixed

- Ranked and Best of Smart Albums no longer fail with "Immich smart search
  returned repeated asset entries" or "Immich Best of search returned repeated
  asset entries" when Immich repeats a photo across result pages (PIC-493).
  Immich 2.x, 3.0.x and 4.0 order text-search results by score alone, so photos
  with the same score can change places between pages. One comes back on a
  later page and another is never returned. Immich 3.1.0 to 3.4.3 break ties
  by photo ID. Pictaria drops the repeat, keeps reading and writes one log
  line with the number dropped. The album still syncs normally. On a complete
  read, a photo Immich skipped is left out and removed from the album if it
  was already a member. It can come back only when Immich returns it.
  A repeat within a single page or in a filters-only Smart Album still
  stops the run and leaves the album unchanged. See
  [Smart Album text-search pagination](docs/IMMICH-COMPATIBILITY.md#smart-album-text-search-pagination).
  - The [Immich compatibility guide](docs/IMMICH-COMPATIBILITY.md#immich-40)
    describes the limited checks on Immich 4.0.0 (PIC-494). That version
    has yet to complete the full compatibility checklist. Immich 4.0 still
    serves `PUT /assets/{id}` for caption writeback and marks it for removal
    in Immich 5.

- Voice searches such as "show me photos from December 2026" or "from 2026"
  now use the local date where each photo was taken (PIC-485). An evening
  photo from New Year's Eve in California stays in December and in that year.
  The search looks for replacements when it drops photos from nearby dates.

- Insights and the voice answers now count a photo's day, month and year in the
  local time where it was taken, as Immich's own timeline does (PIC-477). They
  previously used UTC. A photo taken at 19:30 on New Year's Eve in California
  counted on January 1 of the next year. An early-morning photo east of UTC
  could count on the previous day. After the next Insights refresh, photos
  taken near midnight can change daily and yearly counts and which day or
  month was busiest.
  "When was this taken?" and the Interesting prompt give the local date, and
  the collection span no longer depends on the browser's time zone. A photo
  whose file has no time zone keeps its date.
  - Photo grids, Send to Enrich and Send to Curate use the same local dates
    as the Insights cards that open them.
  - Send to Curate and queued Enrich runs still select up to 1,000 photos.
    Coverage summaries sample up to 5,000. Each read reports truncation
    only if another eligible photo exists beyond its limit (PIC-491).
  - A snapshot built by an earlier version is rebuilt shortly after the server
    starts, whatever the refresh interval. It stays visible until the rebuilt
    one is ready, and an open Insights page picks up the rebuilt one without a
    reload. After every Insights refresh, an open page now also fetches its
    timeline and applied lens again and closes an open year panel.
  - On Immich before 3.1, a photo can repeat across pages of a slice when
    capture times tie. Send to Enrich and Send to Curate refuse the read in
    that case. The grid shows the repeated photo once but can miss another.
  - A photo slice with an impossible date (such as February 31) is refused
    instead of quietly matching every date.
  - Open in Immich links and Smart Album handoffs still use Immich's own date
    filter, which compares the UTC instant, so near midnight they can include
    slightly different photos. Slices queued for Enrich before the upgrade keep
    their original window.
  See [How time is counted](docs/INSIGHTS.md#how-time-is-counted).

### Upgrade notes

- Insights starts a one-time rebuild of the previous snapshot about 30 seconds
  after the first start with Immich connected. Node.js stays at 22.24.0.
- No persisted-state migration is needed from v1.2.5. See
  [Upgrading to v1.2.6](docs/UPGRADING.md#upgrading-to-v126) for the checks
  and how to return to UTC counts after rollback.

## 1.2.5 - 2026-12-18

This patch updates the container's Node.js runtime to pick up the
December 2026 security release. Pictaria Server's own code is unchanged
from v1.2.4.

### Security

- **Node.js 22.24.0:** The container moves from 22.23.5 to
  [22.24.0](https://nodejs.org/en/blog/release/v22.24.0), part of the
  [December 2026 Node.js security releases](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases).
  It stays on Node 22 and Alpine 3.24, pinned to the official multi-platform
  image index digest. CI and publication checks use the same exact Node
  version through `.node-version`.
- **Bare-Node installations** should run Node.js 22.24.0 or a later 22.x
  release. Node 22 reaches end-of-life on April 30, 2027; Node 23 and 25 are
  already end-of-life and receive no security fixes.

### Upgrade notes

- No new setting, data-folder change, or persisted-state migration from
  v1.2.4: persistent-state contract 15, Enrich schema 12, and settings
  version 7 are unchanged. Earlier releases still perform the v1.2 migrations
  when upgrading directly to v1.2.5.
- The `engines` range, the Pictaria Frame protocol, and the Immich
  compatibility floor are unchanged. No Immich or Pictaria Frame upgrade is
  required.
- After updating, restart the container and confirm it stays healthy. See
  [Upgrading](docs/UPGRADING.md#upgrading-to-v125).

## 1.2.4 - 2026-11-24

This patch makes missing Immich API-key permissions visible on the home page
and aligns release checks with the Node.js version in the container.

### Changed

- When the Immich API key lacks permissions Pictaria needs, the home page now
  names them, for example "Immich key is missing permissions: tag.create,
  tag.asset", so you can tell which boxes the key is missing without comparing
  it to the setup guide. A long list wraps inside the status panel on a phone.
  Other Immich statuses are unchanged (GitHub #88).
- Release tests and publication checks now use Node.js 22.23.5, matching the
  container exactly. Automated checks catch a mismatch between the selected
  Node version and the image. The container runtime itself is unchanged.

### Upgrade notes

- No new setting, data-folder change, or persisted-state migration from
  v1.2.3: persistent-state contract 15, Enrich schema 12, and settings version 7
  are unchanged. Returning to v1.2.3 needs no snapshot restore if no other
  migration occurred. Earlier releases still perform the v1.2 migrations
  when upgrading directly to v1.2.4.
- Node requirements, the Pictaria Frame protocol, and the Immich compatibility
  floor are unchanged. No Immich or Pictaria Frame upgrade is required.
- After updating, restart the container and confirm it stays healthy. See
  [Upgrading](docs/UPGRADING.md#upgrading-to-v124).

## 1.2.3 - 2026-11-19

This patch updates the Node.js runtime in the container to pick up Node's
October and November 2026 security fixes. Pictaria Server's own code is
unchanged.

### Security

- **Node.js 22.23.5:** The container image now runs Node.js 22.23.5 instead of
  22.23.2. It includes the Node.js security releases of October 21 and
  November 11, 2026, and stays on Node 22 and the same Alpine base, pinned to
  the official multi-platform image digest.
- **Bare-Node installations** should run Node.js 22.23.5 or a later 22.x
  release. Node 22 reaches end-of-life on April 30, 2027; Node 23 and 25 are
  already end-of-life and receive no security fixes.

### Upgrade notes

- No new setting, data-folder change, or persisted-state migration from
  v1.2.2: persistent-state contract 15, Enrich schema 12, and settings
  version 7 are unchanged. Earlier releases still perform the v1.2 migrations
  when upgrading directly to v1.2.3.
- The `engines` range, the Pictaria Frame protocol, and the Immich
  compatibility floor are unchanged. No Immich or Pictaria Frame upgrade is
  required.
- After updating, restart the container and confirm it stays healthy. See
  [Upgrading](docs/UPGRADING.md#upgrading-to-v123).

## 1.2.2 - 2026-11-18

This patch fixes repeated startup failures on Unraid's default user-share
storage.

### Fixed

- **Startup on Unraid:** Pictaria Server now starts again when its data folder
  is on the user share (`/mnt/user`, the template's default). Previously, it
  could start once and then refuse every later start with a false
  "Persistent-state path collision" error. The startup check now compares
  file identities exactly, including the large inode numbers used by Unraid,
  while still refusing paths that really refer to the same file.

### Upgrade notes

- No new setting, data-folder change, or persisted-state migration from
  v1.2.1: persistent-state contract 15, Enrich schema 12, and settings version 7
  are unchanged. Earlier releases still perform the v1.2 migrations when
  upgrading directly to v1.2.2.
- Node requirements, the Pictaria Frame protocol, and the Immich compatibility
  floor are unchanged. No Immich or Pictaria Frame upgrade is required.
- After updating, restart the container and confirm it stays healthy. See
  [Upgrading](docs/UPGRADING.md#upgrading-to-v122).

## 1.2.1 - 2026-09-12

This patch improves Smart Album compatibility with older Immich versions and
hierarchical tag synchronization with Immich 3.2.

### Documentation

- Added guidance for managed tags and Immich workflows, API-key rotation and
  the resulting inventory refresh, and rechecking person filters after an
  optional Immich recognition reset.

### Fixed

- **Smart Albums on Immich before 3.1** now read metadata through complete
  date windows, avoiding duplicate or omitted photos at unstable page
  boundaries. Matching, exclusion and album-membership reads share the
  compatibility reader; newer Immich versions keep ordinary pagination.
  Legacy counts are checked independently, with one bounded retry on mismatch.
  Unverifiable exclusions or membership leave the album unchanged. Legacy
  exclusion/membership reads also include archived and hidden photos.

- Enrich and Curate tag sync now recover missing IDs from an incomplete
  successful Immich tag-creation response by refreshing the tag list once.
  This avoids a fallback incompatible with hierarchical tags on Immich 3.2;
  unresolved tags remain visible errors handled by the existing sync queues.

### Upgrade notes

- No new persisted-state migration from v1.2.0: persistent-state contract 15,
  Enrich schema 12, and settings version 7 are unchanged. Earlier releases
  still perform the v1.2 migrations when upgrading directly to v1.2.1.
- Node requirements, the Frame protocol, and the Immich compatibility floor
  are unchanged. The legacy Smart Album reader needs `asset.statistics` to
  verify completeness in addition to the existing asset/tag read permissions.
- Targeted live checks passed on Immich 2.7.5, 3.1, and 3.2: Smart Album
  reconciliation and Enrich/Curate tag writes. Broader Server/Frame testing
  against Immich 3.2 remains separate; this is not a blanket compatibility
  certification. See [Upgrading](docs/UPGRADING.md#upgrading-to-v121).

## 1.2.0 - 2026-09-10

This release focuses on Enrich: reusable profiles, predictable run settings,
faster library discovery, useful performance history, and automatic AI-tag
synchronization to Immich.

### Added

- **Enrichment profiles** pair reusable prompts and taxonomy. Create, copy,
  edit, archive, and restore profiles in Settings; select one active profile
  on Enrich for library sweeps, queued jobs, retries, and Daily Enrich.
- **Saved run settings** preserve the exact prompts, taxonomy, provider/model,
  and processing options used for each run. Running work and automatic retries
  keep those inputs when Settings changes. Run all uses one saved profile
  revision for the batch.
- **Enrich performance**, linked from Enrich and Settings, shows run history
  and compares setups by request speed, reliability, and throughput. Details
  include photo/request times, retries, timeouts, median and average times,
  Copy, and photo links to Immich. Missing or expired measurements remain
  explicit; older runs do not acquire invented timing data.
- **Configurable history retention** keeps 100–1,000 run summaries and
  Performance entries, with logs independently limited to the newest 0–100
  runs. Defaults remain 100 each; photo/request detail has separate bounds.

### Changed

- Library sweeps and Daily Enrich use a resumable local inventory and SQL
  eligibility checks instead of repeatedly walking already-enriched photos.
  Later runs fetch changed metadata; periodic full reconciliation catches
  missed changes. Large or interrupted discovery saves progress and reports
  incomplete work honestly.
- Every newly successful enrichment queues its AI tags for Immich, whether
  Send to Curate is on or off. Sync retries survive restart without repeating
  inference. Enrich shows pending/failed sync and a retry action; a separate
  backlog and coordinated writes preserve Curate responsiveness.
- **Send to Curate** on library sweeps adds only photos successfully enriched
  by that run. Explicit targeted selections can still send existing results.
- Provider and active-profile controls share one Enrich card. Profile editing
  lives in Settings, and Recent Runs focuses on processed photos rather than
  routine already-enriched skips. Logs retain compact discovery diagnostics.
- Lowering history limits prunes older records after confirmation. Raising
  limits cannot restore deleted history.
- First-run, configuration, and backup guides now cover the profile workflow,
  automatic AI-tag sync, performance page, and history controls.

### Fixed

- Settings changes cannot mix prompts or taxonomy within an enrichment run.
  With Only unenriched off, reprocessing checks use actual inference inputs;
  label-only or live review-policy changes do not force new AI calls.
- An Immich connection change cancels active enrichment and invalidates queue
  resolution instead of switching libraries midway through a run.
- Unexpected eligibility metadata excludes affected photos with diagnostics
  rather than blocking every sweep at the same page.
- Turning Enrich off pauses Daily Enrich, caption writeback, and automatic
  AI-tag sync while preserving pending work and saved preferences.
- Profile creation clearly distinguishes Pictaria templates from copies of
  saved profiles; new installations start with **My profile**.

### Upgrade notes

- This release uses **Enrich schema 12, settings version 7, and persistent-state
  contract 15**. Startup creates a complete pre-migration recovery snapshot.
  Keep that snapshot and the prior image/version; rollback requires restoring
  the snapshot with the matching older build, not opening upgraded state with
  older code. See [Upgrading](docs/UPGRADING.md#upgrading-to-v120).
- Existing effective prompts/taxonomy seed the initial active profile once.
  Check it in Settings after upgrading. Saved profiles then own inference
  content; the live Curate review policy remains separate. Earlier v1.2 preview
  queue pins are cleared while selections and historical snapshots remain.
- **Only unenriched** still skips every prior success. With it off, historical
  results lacking a known configuration may be reprocessed. Legacy failures
  no longer count toward the current configuration's failure limit, so
  subsequent sweeps may make fresh provider calls for previously stuck photos.
- Automatic tag sync requires Immich tag permissions. Pictaria manages the
  entire **ai/** namespace: re-enrichment can remove stale or manually added
  tags within that namespace. Human **frame/** decisions and unrelated tags
  remain intact. AI-tag searches/albums can include photos before curation.
  Existing enriched photos are **not** automatically backfilled on upgrade.
- The first budgeted library sweep builds the inventory. A full metadata
  reconciliation is expected on the first sweep after 24 hours; ordinary new
  uploads are discovered incrementally even with older capture dates.

## 1.1.0 - 2026-09-03

### Added

- Optional **Daily Enrich** runs can process a user-set budget of new,
  unenriched photos once per day with the currently selected provider. The
  Settings UI remembers the browser's time zone, busy manual runs keep
  priority, and the result appears in normal run history.
- A generic OpenAI-compatible provider can now connect Enrich, the Curate AI
  referee, and provider-selectable voice answers to llama.cpp and similar
  chat-completions servers using a configurable base URL, model, and optional
  bearer key. It uses portable JSON-object output and keeps Pictaria's full
  local response validation.
- Curate decision confirmations now offer a five-second **Undo (Z)** action
  for individual photos and whole Stacks, returning the most recently decided
  photos to the queue without interrupting the review flow.
- Enrich Recent Runs cards now offer **Re-run N failed photos** for content
  and infrastructure failures that still need work. The server recalculates
  the set at click time, so later successes, deleted photos, and deliberately
  discarded photos are never reprocessed from a stale card.
- Enrich Recent Runs now show privacy-safe end-to-end throughput for successful
  photos, with the provider, model, and an optional operator-authored inference
  host label for comparing setups without adding prompts or provider responses
  to run history.
- Enrich Recent Runs now starts with the newest 20 summaries and offers
  **Load more** until every retained run is visible, including its log and any
  still-retryable failed photos.

### Changed

- Settings now keeps Immich description-sync status and its backfill action
  beside the writeback control, with plain-language photo counts for synced,
  unchanged, queued, and failed states.
- Settings now identifies Voice TTS as a Pictaria Frame feature and clarifies
  where its provider connections and Frame-owned voice controls are configured.
- Enrich cancellation now aborts the active AI-provider request immediately
  instead of waiting out that photo's provider timeout. The cancelled photo
  remains retryable on the next run, and queued work stays in place.
- The persisted Settings contract advances from the shipped version 3 to 6
  and the installation-state contract from the shipped version 5 to 8;
  intermediate versions were never released. Existing installations take the
  standard automatic pre-migration recovery snapshot before adopting the
  additive provider, per-run benchmark-context, and Daily Enrich settings.
- Enrich now retries a photo twice when any configured provider reports a
  temporary 429 or 503 response, honoring bounded `Retry-After` guidance and
  keeping cancellation responsive during the wait. Persistent overloads stop
  multiplying those waits across a run until the provider responds again. The
  Curate AI referee also uses bounded provider retry guidance before its
  existing five-minute fallback.

### Fixed

- A server shutdown that outlasts an Enrich run's drain now records exactly
  one interrupted Recent Runs entry. If abandoned work later settles, it
  cannot append a contradictory outcome or advance the queued job.

### Compatibility

- A 1.0.1 installation migrates persisted Settings from version 3 to 6 and
  the installation-state contract from version 5 to 8. It creates and verifies
  the standard automatic pre-migration snapshot before applying the additive
  provider, run-context, and Daily Enrich settings.
- Before upgrading, operators using a custom `BACKUP_DIR` must complete its
  one-time adoption as documented in [Backup and restore](docs/BACKUP.md).
  Startup intentionally stops if that destination is unavailable or unadopted,
  even when scheduled backups are disabled, rather than migrating without a
  verified recovery point.
- A rollback to 1.0.1 after 1.1.0 has started requires restoring the complete
  pre-migration snapshot before the older server is started. Pointing 1.0.1 at
  a 1.1.0-migrated data directory is not the documented rollback path.
- The Frame protocol, Node requirements, and Immich 2.0+ compatibility floor
  are unchanged. Docker Compose installations should download the 1.1.0
  Compose file and review the new OpenAI-compatible and Daily Enrich settings.

## 1.0.1 - 2026-09-02

### Changed

- Curate now offers the same synchronized **Load more** control below the
  photo grid, so long review sessions do not require scrolling back to the
  toolbar for another page.

### Fixed

- Enrich rejects caption prompt labels and placeholder text from small vision
  models instead of storing them as captions, and explicitly tells models to
  return caption text only.
- Docker Compose now forwards every documented non-path enrichment, AI,
  Curate-referee, voice, and geocoding variable, including LM Studio's token
  cap and temperature. Empty Compose values preserve the same runtime defaults
  as a native installation; custom taxonomy and prompt paths still require a
  matching container mount.
- Curate verifies and repairs both sides of every Immich tag decision, so a
  rejected or reviewed photo cannot finish synchronization while retaining
  `frame/eligible` or `frame/favorite`, and approving a photo likewise removes
  contradictory rejection tags.
- Insights keeps legitimate crowd photos in the library sweep when Immich
  reports more than 100 people. People relationships remain capped and excess
  entries are counted and surfaced instead of aborting the complete snapshot.
- Immich tag verification now distinguishes unavailable tag data from tags
  that remain missing after a repair attempt, and reports the relevant Tags
  feature, API-key permissions, and affected-photo writability checks.
- Insights ignores oversized Immich EXIF fields it does not store, while
  retaining strict bounds for metadata it uses. Malformed numeric metadata is
  left blank, counted, and reported without dropping the asset or the sweep.
  Refresh failures remain visible even when a run ends before the first status
  poll observes it.
- LM Studio Enrich and Curate requests accept validated schema JSON when a
  thinking-capable model returns it in `reasoning_content` with empty ordinary
  content. Voice and other prose never expose that reasoning channel.
- OpenRouter Enrich and Curate requests adapt strict schemas to Google
  Gemini's documented JSON Schema subset while retaining Pictaria's complete
  local validation. OpenRouter failures now expose bounded, credential-redacted
  provider and structured upstream error details; empty responses expose
  request and finish metadata instead of a context-free error.
- LM Studio-compatible local requests use a fresh HTTP connection for each
  generation, avoiding `socket hang up` failures when llama.cpp closes a
  completed connection before Pictaria's stricter validation retry.

### Compatibility

- Persisted-state contracts, the Frame protocol, Node requirements, and the
  Immich 2.0+ compatibility floor are unchanged from 1.0.0. This is a
  code-only update with no startup migration.
- Docker Compose installations should review their `.env` before upgrading.
  Documented non-path settings that earlier Compose files did not forward now
  take effect when configured, including enrichment limits, AI model and
  timeout overrides, and geocoding timeouts.

## 1.0.0 - 2026-08-28

The first public release of Pictaria Server: a self-hosted companion for
Pictaria Frame and Immich libraries.

### Added

- **Insights** provides local collection statistics, people and place views,
  timelines, trips, records, cameras, tags, and photo drill-downs. Optional
  Geoapify place naming uses the operator's own account.
- **Enrich** classifies selected photos into an operator-controlled taxonomy and
  can generate captions. It supports locally operated Ollama and LM Studio, or
  operator-provisioned OpenAI, OpenRouter, Venice, and Ollama cloud providers.
- **Curate** turns selected photos into a durable human-review queue. Related
  photos form Stacks with suggested keepers, keyboard navigation, comparison
  tools, optional AI referee ranking, and explicit keep or never-show choices.
- **Smart Albums** synchronize real Immich albums from saved people, tag, place,
  date, camera, or free-text rules. Optional Best of ranking combines search
  results with enrichment and Curate signals.
- **Frame Remote** reports live frame state and sends targeted commands to one
  of multiple connected frames. Settings can retire old device records.
- **Frame Metrics** records bounded local display counts and voice-command
  labels per device. Voice transcripts are never stored.
- **Voice and Ambient services** provide intent parsing, photo questions,
  one-shot questions, show-search, text-to-speech, weather summaries, and
  optional place naming for compatible Pictaria Frame clients.
- **Custom wake-word management** uploads structurally compatible TensorFlow
  Lite models, publishes their metadata to frames, and includes registered
  models in backups. Wake-word inference remains on the frame.
- **Runtime Settings** configures Immich, AI providers, prompts, voice, Insights,
  Smart Albums, backups, and other optional features without restarting the
  server. Infrastructure-managed environment values remain available.
- **Activity** provides a bounded local history of operational events with
  filters and privacy-limited JSON or CSV exports.
- **Automatic backups** snapshot databases, state files, and registered custom
  wake-word models while the server is running. Scheduled and manual backups,
  retention, off-machine destinations, restore validation, and pre-migration
  recovery snapshots are supported.
- **Docker and bare-Node deployment paths** include a first-run guide, complete
  configuration reference, service examples, backup and restore procedures,
  upgrade and rollback guidance, and Immich compatibility notes.
- **Single-container packaging** stores persistent state in one `/data` volume
  and exposes an application API plus an always-open health endpoint on port
  4080. Unauthenticated health responses contain only minimal status fields.

- Production installation and upgrade instructions select an explicit source
  release and its matching numeric container image tag. Moving `main` is a
  development preview, not a production upgrade path.
- Browser administration authenticates with an HttpOnly session cookie; the
  application password is never retained in browser storage. Sessions survive
  ordinary restarts and expire when the password changes.
- Startup requires a non-empty `APP_PASSWORD` unless the operator explicitly
  enables insecure open mode. Open mode remains visibly identified and retains
  browser-origin protections.
- Settings and persisted state use schema-versioned, atomic updates. Established
  installations receive a verified pre-migration snapshot before a
  persisted-state migration can begin.
- Enrich and Curate are independent, composable workflows: an Insights slice or
  completed enrichment run can enter Curate, and existing decisions are not
  reopened unless the operator explicitly asks.
- Provider credentials saved in Settings remain bound to the server identity
  for which they were configured, including across restores and restarts.
- Smart Album schedules restored onto another installation require local review
  before they resume.
- Both HTTP and HTTPS Immich endpoints are supported. Private certificate
  authorities must be trusted by the Node process inside the container.

### Reliability and data safety

- Database migrations, Insights publication, enrichment records, Curate
  decisions, Smart Album state, and settings saves commit atomically so an
  interrupted write cannot publish a partial generation as healthy state.
- Backups use online SQLite copies, private permissions, atomic publication,
  cross-process locking, ownership evidence, destination adoption, and complete
  recovery-point retention. Missing mounts and incomplete snapshots fail
  visibly instead of silently becoming the newest backup.
- Startup refuses to replace expected persistent state with an empty install
  after loss, corruption, an unsafe symlink, or a failed required migration
  snapshot.
- Smart Albums serialize concurrent changes, preserve every rule field across
  restarts, reconcile exact membership, and fail closed when Immich pagination
  or candidate data is incomplete.
- Enrich and Curate queues, retries, restored work, image downloads, provider
  replies, grouping, pagination, and background processing have explicit time,
  item, and byte limits. Provider outages do not consume a photo's permanent
  failure allowance.
- Insights builds into staging tables and publishes only a complete generation;
  cancelled, failed, or truncated sweeps leave the previous good view intact
  and report their state honestly.
- Frame command routing never broadcasts a targeted command to another device,
  display-report retries are idempotent, and event streams have fixed capacity
  with backpressure cleanup.
- Immich, provider, weather, geocoding, and text-to-speech deadlines cover both
  response headers and bodies. Redirects cannot reinterpret configured service
  boundaries.
- Curate review controls, long filenames, tall Stacks, compare navigation,
  queue pagination, provider persistence, and mobile navigation remain usable
  across supported screen sizes and long-running jobs.

### Security and privacy

- Pictaria Server has no telemetry, analytics, or Pictaria-operated cloud
  service. Optional provider requests occur only through services the operator
  configures and are described in the Privacy and Configuration documentation.
- Browser sessions, cookie-authenticated mutations, open-mode browser requests,
  Host validation, reverse-proxy handling, request content types, login delays,
  and bounded per-client and global password-attempt limits are enforced.
- Health responses reveal only a minimal unauthenticated shape. Sensitive
  prompts, transcripts, captions, provider errors, credentials, and request
  bodies are excluded or redacted from Activity and diagnostic output.
- Outbound credentials remain scoped to their configured authority. Redirects
  are rejected, fixed API paths cannot be reinterpreted by a configured URL,
  and restored credentials do not silently move to another server.
- File-backed state, wake-word models, backups, and restored databases use
  symlink-safe boundaries, private permissions, atomic replacement, quotas,
  format validation, and size limits.
- Image proxies validate bounded raster responses before serving them, and all
  externally supplied JSON, search plans, filters, identifiers, and downloads
  are subject to explicit resource limits.

### Requirements and compatibility

- **Node:** `^22.16.0 || >=23.8.0`. Earlier builds do not provide every
  `node:sqlite` API required by the server and fail at boot.
- **Immich:** 2.0 or newer. This release has been tested with Immich 2.7.5 and
  3.1.0; other compatible versions may work but are not explicitly validated.
- **Container platforms:** `linux/amd64` and `linux/arm64` are built by the
  release workflow.
- **Deployment boundary:** Pictaria Server is designed for a LAN or private VPN
  and uses one shared administrator password. Do not port-forward it directly;
  use an HTTPS reverse proxy or private VPN for access beyond the LAN.
- **License:** GNU Affero General Public License, version 3 only
  (`AGPL-3.0-only`).
