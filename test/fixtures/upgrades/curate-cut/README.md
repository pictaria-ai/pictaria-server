# Sealed upgrade fixtures

Only synthetic data. The suffix identifies the persistent-state version.
The v15 installation was opened and sealed with the stores at tag
`v1.2.7`, starting with the synthetic whole-install-v1 fixture. It includes
two additional review members with pending and parked decisions and an
enabled gold-star referee. The v28 installation is a copy opened with
`7fa9dc8`, with an additional decision, provider pause, availability flags
and the seven development settings saved. The current referee is off on
that copy while both preview preferences are on.

The SQL files capture those databases before the cut. They create the
virtual tables directly so SQLite rebuilds its own FTS internals. Frame,
Insights, Smart Albums and the inert wake-word model are common to both.
The model directory is copied from whole-install-v1. No server process,
worker, network connection or tag is needed to materialize these fixtures.

Keep the fixtures frozen. Add a new baseline for a future contract change.
