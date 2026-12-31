# Curate decisions and Pictaria Frame

On `/curate.html`, **Keep best** approves the keeper and marks the rest
reviewed. The page sends one `selection` to `POST /api/review/decision`.
Every photo must still belong to the review list and be undecided. Keeper
IDs must form a unique subset. If any member fails validation, nothing
changes. The other review actions use the same decision store.

## Saving and undoing

The Server commits the local tags, previous values, per-tag intent and one
receipt in a single Enrich database transaction. Different changes can
produce several Immich sync jobs. Failure to queue any part rolls back
the whole transaction. A receipt confirms local acceptance. Check the sync
status on Curate to see whether the remote changes have finished.

Undo sends the issued `operationId`, `kind` of `undo` and `targetOperationId`
to `POST /api/review/curate/operations/apply`. This endpoint accepts only
Undo. The page offers Undo for five seconds. The server-issued ID expires
after 30 minutes. Undo restores just the tags touched
by the decision. A later human action on any member, including a Favorite
or Never show choice in Frame, prevents the entire Undo.

An identical retry of an accepted Undo returns its receipt, even after
a restart. The Server rejects a changed target. Outstanding sync protects
receipts. After settlement, receipts are retained for 30 days and expired
operation IDs for another 30 days.

## Sync and recovery

Frame and Curate share the same writer. A pending job names work to check.
The latest local intent for each owned tag determines what to send. A
delayed write or verification must respect newer decisions. If two Frame
actions overlap on one photo, each writes only the tag changes that still
apply. Frame can return after mutation while verification continues.
Automatic AI-tag sync has its own queue and uses the same write coordination.

### Photos from another Immich account

Decisions apply to the whole household. On Immich 4 and later, Server
groups each change by photo owner. It keeps decisions for other accounts
in the queue until it has a key that can write them. Curate shows a separate
count, for example “12 decisions are saved in Pictaria only. The photos belong to another Immich account.”
Waiting does not use attempts or count against the limit of 10,000 photo
references in writable jobs. The status of an operation can be `pending`,
`waiting`, `failed`, `synced` or `superseded`. Retry a failed job to let
Server separate its photos by owner. Only failed jobs can be dismissed.
Dismissing one removes that job permanently.

Server has to identify the key's account again after each restart or
connection change. Until then, all jobs count toward the limit and use
the usual retries. If Immich stays offline through a restart, check for
parked jobs in Curate and retry them once the connection is back.

For an identified other owner, Frame receives HTTP 502 with
`decision_sync_pending` and displays the applicable message.

- “Saved in Pictaria. Frame can't hide this photo yet, because it belongs to another Immich account.”
- “Saved in Pictaria. It can't be marked in Immich, because the photo belongs to another Immich account.”

Frame keeps the photo in rotation. Its hide list comes from the tags of its
own account. Smart Albums that rely on those tags can still include the
photo. For the main account, Frame can report success as soon as Immich
reports adding a tag. If Immich reports zero changes, Server reads the
photo to confirm the requested tags and, for Never show, the removal of
`frame/eligible`. The background worker still checks and repairs later.

### Unavailable photos

If a photo returns from the trash or comes back online, try the action again.
When a saved offline or trash flag would block a Curate decision, Undo,
Favorite or Never show, the Server asks Immich about just the flagged photos.
It checks up to 10 photos per action, with five seconds for the whole check.
Above 10 it refuses the action without a lookup. For bulk review, try
smaller selections. Undo always covers the entire original selection.
If more than 10 of its photos are flagged, the count must drop to 10 or
fewer before the Undo expires.

Immich must identify each photo and explicitly report that it is both online
and out of the trash. A missing photo, an error or an incomplete response
leaves the action unsaved and the flags in place. The Server checks the
whole action again before saving. A photo already recorded as missing still
blocks the action until an ordinary asset refresh finds it. Replaying a
successful Undo needs no lookup.

Normal asset updates for review photos keep omitted flags and clear each
flag explicitly set to false. Sync checks saved flags during its usual
Immich read. Unavailable photos can be retried individually while healthy
members finish. The current page uses `/api/review/sync-status`,
`/api/review/sync-dead` and `/api/review/sync-dead/retry` for recovery.

On upgrade, pending and parked jobs adopt current local choices once.
Malformed jobs remain subject to the existing quarantine checks. To
roll back, restore the [complete recovery snapshot](UPGRADING.md#rolling-back)
with the matching Server version.
