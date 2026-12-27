# Smart Albums — saved searches that keep real albums fresh

Smart Albums (`/albums.html`) turns a search — structured filters, an
Immich text search, or both — into a **real Immich album** and keeps it
matched to that search on a schedule. The albums are ordinary Immich
albums: Pictaria Frame displays them, the Immich UI opens them, sharing
works. Pictaria's part is the rule that fills them.

## Building a rule

A rule needs an album name and at least one match criterion:

- **Immich Text Search** — Immich's semantic (CLIP) search, e.g.
  "sunset at the beach". Results come back in relevance order, which the
  album keeps unless Best of re-ranks them. Text searches page through
  Immich's ranked results, so previewing or creating one can take 30+
  seconds on a big library.
- **Structured filters** — any combination of: people (match **all**
  or **any**, or **Only this person** to keep photos where the chosen
  person appears alone), tags (**all** or **any**), city/neighborhood,
  state/region, country (cities and countries accept several values,
  matched as OR), camera make and model, a taken-date range, and
  [months of every year](#months-of-every-year).

The two combine (text search AND filters), with restrictions the
builder rejects with clear messages: the **any**/OR match modes for
multiple people or tags, multiple cities, multiple countries, months, and
**Only this person** all work only in filter-only rules — no text
search alongside them. Multiple countries also can't be combined with
a city or state (which country would the city belong to?), and **Only
this person** needs exactly one selected person with the **all**
people mode.

Each filter collection accepts up to 25 entries; identifiers are limited to
200 characters, as are names and location/camera values. Ranked searches are
limited to 1,000 characters and album names to 200.

**Result Size** defaults to **All Matching Photos**. Filtered and search rules
read until Immich reports a complete result. If the configured reading bound is
reached first, Pictaria adds the trustworthy matches found so far but preserves
every existing album member and shows a warning because the full result is not
known. Increase `ALBUMS_MAX_SEARCH_PAGES` if a larger library routinely reaches
that bound. Best of has a hard cap of 5,000. Switch to **Limit** to keep only the
top N (pre-filled 50, up to 5,000). **Preview** runs the exact search and shows
the first results plus honest counts before anything is created.

Creating the rule does the first fill immediately: the Immich album is
created, the current matches are added, and the rule joins **Managed
Albums** with its run stats.

### Months of every year

**Months, every year** limits a filter-only rule to some months, whatever the
year: tick December for "every December". Any mix works. Four buttons tick a
season of three months each, and a second click takes them away again. Only the
months are saved, so Dec–Feb is winter in the north and summer in the south.
Tick none for the whole year. With **Taken From** or **Taken To**, both must
match.

The month is the one on the calendar where the photo was taken, as Immich and
Insights show it. A photo taken in California at 11 PM on December 31 counts as
December, although it was already January in other places. Immich gives every
photo a date: a scan without a capture date has the date of its file until you
correct it in Immich, and the next update then moves the photo.

The album's row shows the months as "Every year: Dec–Feb". They can't be changed
later; create a new album instead.

Immich can't search by month. With Immich 3.1 or later, Pictaria reads the
newest photos first and skips from one chosen month to the end of the next
earlier one, so it reads only part of the library. That includes versions newer
than the ones Pictaria was checked with. It skips only while Immich returns the
photos in that order. If the order changes after a skip, or a photo has no
readable date, the update stops and the album stays as it is. Before 3.1, and
when the version is unknown, Pictaria reads every photo that matches the other
filters.

If the saved months can't be read, or stand next to a text search or Best of, for
example in a file that was edited by hand, that rule stops. Its row says so, and **Run** and
**Review & enable** are refused. It never turns into a rule for the whole year,
and other rules keep working.

### How large a rule can be

A rule can need at most **500 searches** in Immich. A text search is one
search. A filter-only rule needs one search for every combination of its
cities, its countries, its tags, and its people when they match **any**:
17 cities is 17 searches, and 6 tags × 10 cities is 60. These are added on
top:

- one search for each blanket-exclusion tag;
- one to look up the tags in Immich, unless the exclusion list is empty;
- one to read the photos already in the album.

So a rule with one tag, 17 cities, and the default exclusion needs 20. Preview,
create, and every update use this same count, before the first search. A
rule above the limit is refused, also when its Result Size has a **Limit**. If
only the blanket-exclusion tags decide it, Pictaria first looks them up in Immich.

How many photos each search returns isn't known in advance, so Pictaria also
counts while it reads. For one preview, create, or update, reading can take up to
500 requests and 5 minutes, and return up to 500,000 photos. The 500 requests
include every result page, the version lookup, and the extra date windows,
visibility partitions, statistics checks, and retries that Immich before 3.1
needs, so a large rule reaches the limit sooner there. The 500,000 photos include
photos returned more than once. Time is checked before and after each request.

All reading comes before the first change. If it reaches one of these limits, a
preview shows an error, create makes no album, and an update leaves the album as
it is. Adding and removing photos afterwards takes extra requests and time, which
these limits don't count.

With Immich 3.1 or later, each search also has its own limit of 25 pages
(`ALBUMS_MAX_SEARCH_PAGES`), which is 25,000 photos by default. In a rule with
months the 25 pages count again after each skip. So a rule with months, or several
searches together, can fill an album with more than that, but reading it back is one
search, and the next update stops with "exceeded its 25-page traversal limit".
Raise the setting if you want an album that large. Older versions are read in date
windows with a [limit of their own](#configuration).

## Three kinds of rule

The mode is picked implicitly by what you fill in:

| Mode | You provided | Order in the album |
| --- | --- | --- |
| Filtered | filters only | Newest first |
| Search | a text search (± filters) | Immich's relevance order |
| **Best of** | a text search (± filters) + the Best of toggle | Your library's own quality signals |

## Best of — confirmed matches, ranked by your library

Immich's semantic search ranks the *whole library* and never says where
the real matches end — so a capped "Top 50" album fills its tail with
noise. **Best of — keep only confirmed matches, ranked by your
library** fixes both halves:

1. **Corroboration.** Each search hit must be confirmed by your own
   enrichment data ([Enrich](ENRICH.md)): an `ai/*` tag whose words
   match the query (loose stemming — plurals collapse and longer words
   prefix-match, so "mountain" claims "mountainside" but "ski" never
   claims "skyline"), or a caption that matches it in the full-text
   index. Photos that aren't enriched yet can't be confirmed —
   they are counted and reported, never guessed at.
2. **Knowing when to stop.** Collection pages through the search and
   watches the confirmation rate per page. When it collapses — below
   40% or below half the first page's rate, whichever is higher, for
   two consecutive pages — the search has faded into tail noise and
   collection stops. It also stops when Immich runs out of results or
   enough survivors are in hand (3× the cap, bounded at 5,000 —
   headroom so late drops can't starve the album).
3. **Ranking.** Human decisions outrank model scores: Curate favorites
   first, then kept photos, then undecided; photos a human passed over
   sink to the bottom, and `frame/never-show` is out entirely. Ties
   break by frame-worthiness score, then aesthetic score, then the
   Immich heart, then original search order.

Every run records what happened: confirmed count, how many hits weren't
enriched, how many were dropped as unconfirmed or never-show, pages
scanned, and why collection stopped (`exhausted`, `enough`, `faded`, or
the page limit). A Result Size **Limit** is recommended with Best of —
it's the cap that makes "your best 50, not Immich's first 50"
meaningful.

## What a run does

Scheduled and manual runs normally sync the album to the current matches.

- New matches are added (in batches of 50).
- Anything in the album that no longer matches comes out: photos whose
  metadata or tags changed, photos that fell below a ranked cap, and
  photos added to the album **by hand in Immich** — the album belongs to
  its rule.
- If Immich refuses a new photo, one old photo stays in its place, so the
  album keeps its size. See
  [When Immich refuses photos](#when-immich-refuses-photos).
- The rule's card shows the matched, added, and removed counts plus a
  Best of summary (confirmed, unconfirmed dropped, not yet enriched);
  the full run record — skipped counts, warnings, and the complete
  Best of stats — is stored on the rule and returned by the API.
- Reconciliation is fail-closed. Malformed pagination records an error and
  changes no album membership. A trustworthy All-results traversal that reaches
  its page limit (`ALBUMS_MAX_SEARCH_PAGES`) is safely additive: matching photos
  found so far can be added, but no existing member is removed. A deliberate Top-N limit or Best-of cutoff
  is still a complete selection, subject to the checks below.

### When an album stays unchanged

Before adding or removing anything, Pictaria checks the final selection after
exclusions. If one of these two checks stops the update, the entire album stays
as it is. Filter-only rules skip both checks.

- **Size**, for **ranked text search** and **Best of**: fewer than half as many
  photos would remain. A 120-photo album can update to 60 or 100 photos, but an
  update to 40 waits. This checks the final size even when new photos replace
  old ones.
- **Swap**, for **ranked text search** in an album of at least 10 photos: more
  than half of the album would be replaced by photos that were already in Immich
  at the last successful update. That is what a partly rebuilt Smart Search looks
  like: the album stays full, but with other photos. Photos added to Immich since
  that update don't count, so a large new import can still change the album.
  Best of skips this check, because your own tags and captions confirm its photos.

**Managed Albums** shows the reason under the rule. The server log records
it too. The counts from the last successful run stay visible, and the next
scheduled run checks again. Use **Run** to check again sooner.

- If no photos match, wait for search to recover or check the rule. You
  cannot approve an empty result.
- If you expect the change, for example after lowering **Limit** or after
  choosing another Immich search model, choose **Update anyway**. Pictaria
  checks the photos again and applies only that change, once. If the album or
  selection changed, review the new result first.

**Before rebuilding Immich Smart Search**, pause ranked and Best of rules.
Wait until the rebuild finishes before running or resuming them. With the
recommended permissions, Pictaria cannot tell when Immich is rebuilding. The
checks catch the big changes, but a search that is missing only some photos can
still change up to half of an album.

### When Immich refuses photos

Immich answers for each photo that Pictaria adds. If it refuses some, the update
still counts: for each refused photo, one photo that would have been removed
stays, the newest first. The row says **Partly updated** with the numbers. In an
album without a limit, a photo that no longer matches can therefore stay until
the next update. A photo with a blanket-exclusion tag never stays this way, and
neither does one that you marked "never show" in Pictaria.

If Immich refuses every new photo, nothing is removed and the album shows as not
updating. Pictaria tries again at the next scheduled update; choose **Run** to
try sooner. A photo that is already in the album is not a refusal.

### When an album is not updating

If an update fails, Pictaria shows it in three places:

- the album's row under **Managed Albums** says **Not updated since** the date
  of the last successful update, with the reason. An album whose first update
  failed says **Never updated**;
- a line above the list names every album that is not updating. Choose a name to
  go to its row;
- the **Albums** card on the home page shows an amber dot and the number, for
  example "6 albums · 4 not updating".

The line and the number also include albums that a
[check](#when-an-album-stays-unchanged) left unchanged.
They leave out paused albums, because nobody expects those to update. A paused
album still shows its last error in its row.

If Immich gave no usable answer, Pictaria first tries again by itself after
15 minutes, then after 1, 4, and 12 more hours. Until the last of these tries
the row says **Waiting for Immich** with the reason and the time of the next
one, and the album isn't counted as not updating. This covers a timeout or lost
connection, maintenance mode, searches that Immich doesn't offer at the moment
(404), too many requests (429), a request timeout (408), and server errors (5xx).
If the last try fails too, the album shows as not updating, and the next update
comes one normal interval after the first one that failed. If you choose **Run**
and that run fails too, the waits start again from 15 minutes. Changing the
interval or pausing the rule ends them.

After other errors, for example a rejected API key, Pictaria tries again at the
next scheduled update; choose **Run** to try sooner. If a limit was the reason,
trying again rarely helps, and the filters of a saved rule can't be changed.
Create a new album with fewer people, tags, cities, or countries. That makes a
new Immich album, so select it in Pictaria Frame if the old one was shown there.
Then delete the old rule. Its Immich album and photos stay until you remove them
in Immich.

### Search results and pagination

**Repeated photos in a text search.** Immich 2.x, 3.0.x and 4.0 order
text-search results by score alone (Immich 3.1.0 to 3.4.3 also order them by
ID), so photos with the same score, such as exact copies, can change places
between two page requests. A photo can then come back on a later page while
another is never returned. When a Search or Best of rule reads more than one
page, Pictaria drops the repeat, keeps reading, and writes one line to the
server log with the number of repeats it dropped. The photo that was never
returned is missing from that run: it is not added, and if it was already in
the album, the run can take it out. It comes back only when Immich returns it,
which may not happen while the tie stays at a page boundary. A Search rule
whose Limit fits in one page (1,000 photos by default) reads only one page and
is not affected. A photo repeated within one page, and any repeat in a
filters-only rule, is still malformed pagination: the run records an error and
leaves the album unchanged. See
[Smart Album text-search pagination](IMMICH-COMPATIBILITY.md#smart-album-text-search-pagination).

**Older Immich versions.** Immich 2.x and 3.0.x can reorder photos with equal
capture timestamps between metadata-search pages. Pictaria uses complete,
overlapping date windows for metadata matching, blanket exclusions, and
existing album membership on versions before 3.1. Unknown versions use the
same conservative path; version lookup network/authentication failures remain
errors. Version information is resolved once per read session. Known stable
3.1+ versions retain ordinary paging.

Legacy reads request up to 1,000 photos at once, irrespective of the configured
page size. Each window must fit completely in one response; an unfinished
parent sample is never treated as complete. A statistics query compares the
unique raw count in the covered range, before local filtering or Top-N
truncation. A mismatch restarts that read once within the shared budget; a
second mismatch leaves album membership unchanged. Matching counts do not
guarantee an atomic snapshot if the library changes concurrently.

Exclusions and existing membership must be fully read before any additions or
removals. On legacy versions these reads explicitly include timeline, archive,
and hidden visibility. A per-search limit affecting only matching may return
completed windows for add-only synchronization, with a warning. More than 1,000 photos
in an indivisible millisecond interval cannot be read safely through this
legacy API: the run reports that their capture times are too close together
and leaves the album unchanged. Updating Immich to 3.1+ avoids that legacy
limitation.

Top-N metadata windows are processed newest first, with deterministic ID
ordering within equal timestamps. Existing expanded-filter combination rules
remain in effect. Ranked text search and Best of retain their relevance
ordering; their exclusion and membership reads still use the compatibility
reader.

### Scheduling

A rule can refresh itself every 1–365 days (default 7).
The scheduler checks every minute for due rules. A failed run records
its error on the card and stays on schedule; if Immich didn't answer, a few
[earlier tries](#when-an-album-is-not-updating) come first. Rules can be
paused and resumed, and each rule's **Run** button starts a sync
immediately — a rule already running (either path) is not started twice.

Schedules are confirmed for the Pictaria installation that created them.
After the upgrade that introduces this safeguard, all previously enabled
schedules require a one-time confirmation. The same is true when Smart Album
state is restored onto another installation or the installation's generated
`session-secret` is lost or regenerated. Automatic runs remain paused and the
rule is marked **Needs review**. Review its target and filters, then choose
**Review & enable** to confirm it locally. The manual **Run** action and the
rule's existing album remain available.

## Blanket exclusions and "never show this photo"

By default every rule blanket-excludes the `frame/never-show` tag — the
tag the "never show this photo" voice or web-remote action applies.
Pictaria Frame independently reads that tag from Immich and excludes the
photo across selected albums, Timeline, Calendar Memories, Show Search,
More From This Day, and remotely selected album rotations. A successful
action also removes the targeted photo from the current rotation right
away; when two portrait photos share the screen, only the named side is
removed. Frame does not have to wait for a smart-album run or album
refresh. See the
[Pictaria Frame guide](https://pictaria.ai/frame-guide#server)
for the complete display behavior.

Smart Albums remove photos carrying blanket-exclusion tags on the next
complete update and never re-add them while they remain excluded. When a
check holds an update, or Immich refuses every new photo, even those photos
stay in the Immich album.
Pictaria Frame still enforces `frame/never-show` independently.

**Blanket Exclusion** in the rule builder replaces that default with
your own list of excluded tags (say, a `private` tag). An exclusion tag
that doesn't exist in Immich yet is reported as a warning on the run
rather than silently ignored. Explicitly configuring the list — even to
empty — takes full control: the `frame/never-show` default applies only
while the list was never configured.

## Lifecycle and safety

- **Creation order is deliberate:** the Immich album is created first,
  then the rule record is saved locally — and if that save fails, the
  just-created (still empty) album is deleted again so nothing is
  orphaned. If even that cleanup fails, the log names the orphan album
  so it can be removed by hand. This rollback is the only thing the
  `album.delete` permission is ever used for.
- **A failed first fill self-heals.** The rule record is saved before
  photos are added, so if Immich hiccups partway through the initial
  add, the rule and album stay with the error on the card — and the
  next run (scheduled, an earlier try, or **Run**) reconciles membership to
  the rule.
- **Deleting a rule deletes only Pictaria's rule record.** The Immich
  album — and every photo in it — stays. Remove the album in Immich if
  you no longer want it.
- **Rules live in `data/smart-albums.json`**, written atomically
  (temp file + rename) and quarantined with a `.corrupt` suffix rather
  than half-loaded if the file is ever damaged. It's part of the
  standard [backup](BACKUP.md) snapshot.
- **Immich permissions:** runs use search plus `album.read`,
  `album.create`, `albumAsset.create`, `albumAsset.delete`, and (for
  the creation rollback only) `album.delete` — the exact key checklist
  lives in [Getting started](GETTING-STARTED.md).

## From Insights

The [Insights](INSIGHTS.md) page can turn a slice into an album: where
a number maps to search criteria (a person, place, tag, camera, or date
range), its album link opens the rule builder pre-filled with exactly
that slice, ready to preview and create — same pipeline, same rules.

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `ALBUMS_SEARCH_PAGE_SIZE` | `1000` | Page size for ordinary paging. Legacy metadata windows always request 1,000. |
| `ALBUMS_MAX_SEARCH_PAGES` | `25` | Ordinary pages per search. A legacy metadata traversal/visibility partition instead allows up to `4 × value + 4` requests, including count checks and a retry, to accommodate window splitting. All reads still share the fixed 500-request run budget. The value doesn't change [how many searches a rule can need](#how-large-a-rule-can-be). |

Result Size itself is per-rule (default 50, maximum 5000).

## API

Authentication follows the server-wide rule — required whenever
`APP_PASSWORD` is set. Under `/api/albums`:

- `GET /api/albums/jobs` — all rules with their stats. `notUpdating` is true
  for a scheduled rule whose last update failed or was held; `waitingForImmich`
  is true while a failed update waits for one of its earlier tries, and then
  `notUpdating` is true only if the album is also held; `refusedByLimit`
  is true when a limit on searches, requests, time, or photos was the reason.
  All three are worked out for the response and are not stored.
  `lastResult.refusedCount` and `lastResult.keptCount` appear only when Immich
  refused some photos: how many it refused, and how many old ones stayed.
- `POST /api/albums/jobs` — create a rule (creates the album and does
  the first fill). `502 photos_refused` if Immich refused every photo; the rule
  and its empty album stay. `filters.months` is a list of whole numbers from 1
  to 12, for every year; leave it out for the whole year. Any other list, or
  months together with a text search or Best of, is refused.
- `PATCH /api/albums/jobs/:id` — edit schedule, pause/resume, Result
  Size; shortening an interval reschedules from the last run. Enabling a rule
  whose saved months can't be read returns `409 months_unreadable`.
- `DELETE /api/albums/jobs/:id` — delete the rule record (the Immich
  album stays).
- `POST /api/albums/jobs/:id/run` — run now (`409 job_running` if it
  already is). A held run returns `200` with `job.lastHold` describing the
  proposed change. When `job.lastHold.confirmation` contains a string,
  send it as `{"updateAnyway":"…"}` to approve that change once. A changed
  selection returns a new hold for review. An expired confirmation returns
  `409 stale_album_update`. `502 photos_refused` means that Immich refused every
  new photo and nothing was removed.
- `POST /api/albums/preview` — dry-run a search without creating
  anything.
- `GET /api/albums/people?name=` / `GET /api/albums/tags` — pickers for
  the builder.
- `GET /api/albums/assets/:id/thumbnail` — preview thumbnails.
- `GET /api/albums/config` — paging limits and defaults.
