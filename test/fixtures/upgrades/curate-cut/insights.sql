BEGIN TRANSACTION;
CREATE TABLE asset_people (
  asset_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  PRIMARY KEY (asset_id, person_id)
) WITHOUT ROWID;
CREATE TABLE city_groups (
  city TEXT PRIMARY KEY,
  grp TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE pair_stats (
  person_a TEXT NOT NULL,
  person_b TEXT NOT NULL,
  name_a TEXT NOT NULL,
  name_b TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (person_a, person_b)
);
CREATE TABLE people_stats (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  asset_count INTEGER NOT NULL
);
CREATE TABLE swept_assets (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  taken_at TEXT,
  year INTEGER,
  city TEXT,
  state TEXT,
  country TEXT,
  make TEXT,
  model TEXT,
  lens TEXT,
  is_favorite INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0,
  file_size INTEGER
, day TEXT, lat REAL, lon REAL);
INSERT INTO "swept_assets" VALUES('fixture-asset-1','IMAGE','2024-01-01T10:00:00Z',2024,'Fixture City','Example State','Example Country','Example Camera Co','Fixture Camera','Fixture Lens',1,0,123456,NULL,NULL,NULL);
CREATE TABLE tag_stats (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  count INTEGER NOT NULL
);
CREATE INDEX idx_swept_assets_year ON swept_assets (year);
CREATE INDEX idx_swept_assets_country ON swept_assets (country);
CREATE INDEX idx_swept_assets_day ON swept_assets (day);
CREATE INDEX idx_asset_people_person ON asset_people (person_id);
COMMIT;
PRAGMA user_version=1;
