BEGIN TRANSACTION;
CREATE TABLE accepted_display_reports (
        report_id   TEXT PRIMARY KEY,
        received_at TEXT NOT NULL
      );
CREATE TABLE asset_displays (
  asset_id TEXT NOT NULL,
  device_id TEXT NOT NULL DEFAULT 'frame',
  display_count INTEGER NOT NULL DEFAULT 0,
  first_shown_at TEXT NOT NULL,
  last_shown_at TEXT NOT NULL,
  PRIMARY KEY (asset_id, device_id)
);
INSERT INTO "asset_displays" VALUES('fixture-asset-1','fixture-frame',3,'2024-01-02T10:00:00Z','2024-01-03T10:00:00Z');
CREATE TABLE frame_ledger_device_usage (
        device_id     TEXT PRIMARY KEY,
        display_rows  INTEGER NOT NULL,
        display_bytes INTEGER NOT NULL
      );
INSERT INTO "frame_ledger_device_usage" VALUES('fixture-frame',1,132);
CREATE TABLE frame_ledger_retention (
        singleton       INTEGER PRIMARY KEY CHECK (singleton = 1),
        display_rows    INTEGER NOT NULL,
        display_bytes   INTEGER NOT NULL,
        report_rows     INTEGER NOT NULL,
        report_bytes    INTEGER NOT NULL,
        pruned_displays INTEGER NOT NULL DEFAULT 0,
        pruned_reports  INTEGER NOT NULL DEFAULT 0,
        last_pruned_at  TEXT
      );
INSERT INTO "frame_ledger_retention" VALUES(1,1,132,0,0,0,0,'2026-12-27T01:28:13.660Z');
CREATE TABLE "voice_command_stats" (
      device_id    TEXT NOT NULL DEFAULT '',
      label        TEXT NOT NULL,
      uses         INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT NOT NULL,
      PRIMARY KEY (device_id, label)
    );
INSERT INTO "voice_command_stats" VALUES('','next',7,'2024-01-03T10:05:00Z');
CREATE INDEX asset_displays_retention_idx
        ON asset_displays (last_shown_at, asset_id, device_id);
CREATE INDEX asset_displays_device_retention_idx
        ON asset_displays (device_id, last_shown_at, asset_id);
CREATE INDEX accepted_display_reports_retention_idx
        ON accepted_display_reports (received_at, report_id);
COMMIT;
PRAGMA user_version=0;
