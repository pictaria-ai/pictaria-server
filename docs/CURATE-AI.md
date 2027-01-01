# Curate referee and shared AI connections

The optional referee recommends a keeper with a gold star on `/curate.html`.
It uses the same Stacks as the review grid. [Enrich](ENRICH.md) describes
how the photos are grouped and how image limits and model choices work.

Turn on Stacks, Enrich and the referee to enable checks. By default the
referee follows the selected Enrich provider. Choose a provider or model
in **Settings → Curate** to override it. New checks use the saved selection.
Changing a setting does not move a request already submitted.

**Pause** stops preparation of new checks, including between image downloads.
A submitted request can finish. **Resume** or a Server restart clears this
manual pause. Switching the referee off keeps previous verdicts.

## Shared request scheduling

The referee waits until Enrich finishes so it can judge complete groups.
This applies even if the providers use separate machines. When an Enrich
run starts during a check, it waits for any active request on the same
service to finish.

The scheduler groups requests by service origin. Models or keys at one
origin share a turn. Enrich gets up to ten calls or five minutes before
yielding to a waiting eligible Curate request. A Curate turn is one call.
With [several AI requests at once](ENRICH.md#sending-several-photos-at-once),
Enrich sends nothing new after ten calls or five minutes, and the waiting
request starts when all open Enrich requests have finished.
Retries release the service during their wait. Separate origins can work
independently. The scheduler keeps no persistent job queue.

## Live connection protection and startup

Enrich and Curate share failure protection by endpoint and credential.
The Server stores an opaque identifier, status and recovery deadline in
`curate_ai_backends` in the Enrich database. Pauses survive a restart.
No model URL or credential is stored in this table.

* For an authentication or configuration failure, correct the saved connection
  under **Settings → AI Providers**, then choose **Verify**. This sends one
  synthetic image to the selected provider and may cost money.
* A temporary failure normally allows one recovery request after 30 seconds.
  A failed recovery waits 15 minutes. A longer provider deadline takes
  precedence. The next eligible request tests recovery. No automatic test
  call runs and a stopped Enrich run stays stopped.
* Only the Server holding the database owner lock recovers an interrupted
  request. Opening the database for backup does not reset a deadline.
  An interruption during verification preserves a prior configuration pause.

See [upgrading and rollback](UPGRADING.md#upgrading-to-v130) and
[backups](BACKUP.md) before changing Server versions.
