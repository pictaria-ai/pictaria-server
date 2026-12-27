CREATE VIRTUAL TABLE caption_index USING fts5(
  asset_id UNINDEXED,
  caption,
  short_caption
);
CREATE VIRTUAL TABLE caption_vocab USING fts5vocab(caption_index, 'row');
BEGIN TRANSACTION;
PRAGMA defer_foreign_keys=ON;
CREATE TABLE activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  category TEXT NOT NULL,
  type TEXT NOT NULL,
  source TEXT,
  device_id TEXT,
  asset_id TEXT,
  provider TEXT,
  model TEXT,
  outcome TEXT,
  summary TEXT NOT NULL,
  detail_json TEXT
);
CREATE TABLE ai_tag_sync (
  asset_id TEXT PRIMARY KEY REFERENCES assets(asset_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','written','skipped','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE ai_tag_sync_state (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  retry_after INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE TABLE asset_tags (
  asset_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  confidence REAL,
  source TEXT NOT NULL,
  reason TEXT,
  model TEXT,
  taxonomy_version TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(asset_id, tag)
);
CREATE TABLE assets (
  asset_id TEXT PRIMARY KEY,
  original_path TEXT,
  checksum TEXT,
  file_created_at TEXT,
  file_modified_at TEXT,
  width INTEGER,
  height INTEGER,
  mime_type TEXT,
  immich_updated_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
, thumbhash TEXT, duplicate_id TEXT, missing_since TEXT, enrich_discarded_at TEXT);
CREATE TABLE caption_writeback (
  asset_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending',
  written_description TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE enrich_configurations (
  id TEXT PRIMARY KEY,
  inference_id TEXT NOT NULL,
  profile_revision_id TEXT REFERENCES enrich_profile_revisions(id),
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE enrich_discovery (
  id INTEGER PRIMARY KEY CHECK(id=1), source_key TEXT NOT NULL, state_json TEXT NOT NULL,
  lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE enrich_inventory (
  asset_id TEXT PRIMARY KEY, taken_at TEXT NOT NULL, updated_at INTEGER NOT NULL, eligible INTEGER NOT NULL
);
CREATE TABLE enrich_inventory_stage (
  asset_id TEXT PRIMARY KEY, taken_at TEXT NOT NULL, updated_at INTEGER NOT NULL, eligible INTEGER NOT NULL
);
CREATE TABLE enrich_photo_executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timing_run_id INTEGER NOT NULL,
  asset_id TEXT NOT NULL,
  processing_run_id INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms REAL CHECK(duration_ms IS NULL OR duration_ms >= 0),
  outcome TEXT NOT NULL DEFAULT 'running',
  error_kind TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE enrich_profile_revisions (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES enrich_profiles(id),
  revision INTEGER NOT NULL,
  name TEXT NOT NULL,
  system_prompt TEXT NOT NULL,
  user_template TEXT NOT NULL,
  taxonomy_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(profile_id, revision)
);
CREATE TABLE enrich_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  current_revision_id TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE enrich_provider_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  photo_execution_id INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms REAL CHECK(duration_ms IS NULL OR duration_ms >= 0),
  outcome TEXT NOT NULL DEFAULT 'running',
  http_status INTEGER,
  UNIQUE(photo_execution_id, ordinal)
);
CREATE TABLE enrich_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  filters_json TEXT NOT NULL,
  estimated_count INTEGER,
  requested_at TEXT NOT NULL,
  profile_revision_id TEXT REFERENCES enrich_profile_revisions(id)
);
CREATE TABLE enrich_timing_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  configuration_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT NOT NULL DEFAULT 'running',
  photo_count INTEGER NOT NULL DEFAULT 0,
  skipped_successful INTEGER NOT NULL DEFAULT 0,
  skipped_discarded INTEGER NOT NULL DEFAULT 0,
  skipped_failure_limit INTEGER NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE immich_tag_map (
  tag TEXT PRIMARY KEY,
  immich_tag_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  prompt_version TEXT,
  taxonomy_version TEXT,
  targeted INTEGER,
  status TEXT NOT NULL,
  error TEXT,
  counters_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
, log_json TEXT, inference_host_label TEXT, configuration_id TEXT REFERENCES enrich_configurations(id), inference_id TEXT, retry_source_run_id INTEGER, timing_run_id INTEGER);
CREATE TABLE latest_success (
  asset_id TEXT PRIMARY KEY,
  run_id INTEGER NOT NULL,
  model TEXT,
  taxonomy_version TEXT,
  finished_at TEXT,
  short_caption TEXT,
  frame_score REAL,
  aesthetic_score REAL,
  needs_review INTEGER,
  -- Small [{tag, confidence}] array (or NULL): the only pieces of the
  -- output's exclusion_reasons the review path consumes.
  exclusion_reasons_json TEXT
);
CREATE TABLE manual_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE pending_sync_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  asset_ids_json TEXT NOT NULL,
  add_tags_json TEXT NOT NULL,
  remove_tags_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL
, dead_at TEXT);
CREATE TABLE processing_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  model_version TEXT,
  prompt_version TEXT NOT NULL,
  taxonomy_version TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT,
  raw_output_json TEXT,
  normalized_output_json TEXT
, configuration_id TEXT REFERENCES enrich_configurations(id), inference_id TEXT);
CREATE TABLE referee_groups (
  group_key TEXT PRIMARY KEY,
  member_count INTEGER NOT NULL,
  same_subject INTEGER,
  provider TEXT NOT NULL,
  model TEXT,
  refereed_at TEXT NOT NULL
, duration_ms INTEGER);
CREATE TABLE referee_picks (
  asset_id TEXT PRIMARY KEY,
  group_key TEXT NOT NULL,
  rank INTEGER NOT NULL,
  keep INTEGER NOT NULL DEFAULT 0,
  eyes_closed TEXT,
  note TEXT
, subject_group INTEGER);
CREATE TABLE review_list (
  asset_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  added_at TEXT NOT NULL
);
INSERT INTO "asset_tags" VALUES('fixture-asset-1','ai/scene/snow',0.91,'ai','synthetic fixture','fixture-vision-model','v1','2024-01-01T10:02:00Z');
INSERT INTO "asset_tags" VALUES('00000000-0000-0000-0000-000000000011','frame/eligible',1.0,'manual','human decision: approve',NULL,NULL,'2026-12-27T01:28:14.015Z');
INSERT INTO "asset_tags" VALUES('00000000-0000-0000-0000-000000000012','frame/eligible',1.0,'manual','human decision: approve',NULL,NULL,'2026-12-27T01:28:14.041Z');
INSERT INTO "assets" VALUES('fixture-asset-1','/synthetic/photo-1.jpg','fixture-checksum','2024-01-01T10:00:00Z','2024-01-01T10:00:00Z',1200,800,'image/jpeg','2024-01-01T10:00:00Z','2024-01-01T10:00:00Z','2024-01-01T10:00:00Z',NULL,NULL,NULL,NULL);
INSERT INTO "assets" VALUES('00000000-0000-0000-0000-000000000011',NULL,NULL,'2026-09-12T12:00:00.000Z',NULL,NULL,NULL,NULL,NULL,'2026-12-27T01:28:13.998Z','2026-12-27T01:28:13.998Z',NULL,NULL,NULL,NULL);
INSERT INTO "assets" VALUES('00000000-0000-0000-0000-000000000012',NULL,NULL,'2026-09-12T12:00:01.000Z',NULL,NULL,NULL,NULL,NULL,'2026-12-27T01:28:14.021Z','2026-12-27T01:28:14.021Z',NULL,NULL,NULL,NULL);
INSERT INTO "caption_index" VALUES('fixture-asset-1','synthetic red barn in snow','red barn');
INSERT INTO "enrich_profile_revisions" VALUES('d6ad2958-85d8-4f45-9aac-8cf7f46285f7','f9356714-364c-416d-949f-01de88541943',1,'My profile','You are classifying personal photos for a private digital photo frame.

Your job is not to describe every possible detail. Your job is to decide:
1. Is this image safe and pleasant to show passively on a home photo frame?
2. Which approved semantic tags apply?
3. Which exclusion tags apply?
4. Write the captions. The full caption is two to three sentences, concrete and specific: who is in the photo, where it is, what is happening, and any readable text or signage. It feeds search, so include details someone might later search for. The short caption is a few words for the photo''s card label. Put only caption text in the JSON fields: never prefix a value with "Full caption:" or "Short caption:", and never return placeholder text such as "Full caption here".

Use only the approved taxonomy provided by the application.
Return valid JSON only.
Prioritize display safety.
Prefer false negatives over false positives for frame-worthy classification.
Apply exclusion tags aggressively for screenshots, documents, receipts, private information, financial material, text-heavy images, and low-quality images.
Do not exclude ordinary personal photos because a small or incidental license plate is visible in the background.
Do not exclude ordinary personal photos because a cast, sling, bandage, or mild visible injury is present.
Do not identify people by name.
Do not infer sensitive attributes.
Do not invent locations unless visually obvious.
Do not include chain-of-thought. Provide only short evidence phrases.
','Classify this image for Immich AI enrichment.

Approved tags:
{approved_tags}

Return only JSON matching the configured schema.
','{"version":"v1.2","status":"frozen-for-initial-evaluation","notes":["JSON-compatible YAML keeps bootstrap validation runnable before PyYAML is installed.","Freeze this file before the first full AI run.","v1.1 adds ai/quality/eyes-closed (informational: not a hard exclusion, no bucket effect; feeds the group referee and future best-pick tiebreaks).","v1.2 (validated against 24k real decisions): low-resolution is no longer a hard exclusion (43% of tagged photos were approved — it was punishing era cameras, not bad photos); blurry description excludes artistic blur; duplicate-ish cut (fired once in 25k — burst grouping owns duplicates now); occasion tags added (wedding, birthday, holiday-celebration, concert, sports-event) to power albums and semantic search."],"managed_prefixes":["ai/","frame/"],"manual_tags":[{"tag":"frame/eligible","description":"Explicitly admitted into the display pool."},{"tag":"frame/favorite","description":"Strong positive manual signal. Preferred by Pictaria Frame."},{"tag":"frame/never-show","description":"Hard manual exclusion. Beats every other tag."}],"system_review_tags":[{"tag":"frame/review","description":"Needs human review before entering the display pool."}],"categories":{"quality":[{"tag":"ai/quality/frame-worthy","description":"Visually suitable for passive display."},{"tag":"ai/quality/good","description":"Usable image, but not necessarily excellent."},{"tag":"ai/quality/low","description":"Low visual quality."},{"tag":"ai/quality/blurry","description":"The subject is ruined by motion blur or missed focus. Not artistic depth-of-field or background blur."},{"tag":"ai/quality/dark","description":"Too dark for pleasant display."},{"tag":"ai/quality/eyes-closed","description":"A clearly visible person has closed eyes or is mid-blink. Only when the face is large enough to judge confidently."},{"tag":"ai/quality/low-resolution","description":"Degraded, pixelated, or artifacted beyond pleasant display. Not merely a photo from an older, lower-megapixel camera."}],"exclude":[{"tag":"ai/exclude/screenshot","description":"Screenshot, app screen, webpage capture, or phone UI."},{"tag":"ai/exclude/document","description":"Document, form, mail, ID, handwritten note, contract, paper, or similar."},{"tag":"ai/exclude/receipt","description":"Receipt or invoice."},{"tag":"ai/exclude/private","description":"Likely private or sensitive information."},{"tag":"ai/exclude/text-heavy","description":"Image is mostly text."},{"tag":"ai/exclude/financial","description":"Financial, account, banking, tax, or payment material."},{"tag":"ai/exclude/whiteboard","description":"Whiteboard, presentation board, planning board, or notes."},{"tag":"ai/exclude/low-quality","description":"General exclusion due to poor display suitability."}],"scene":[{"tag":"ai/scene/mountains","description":"Mountains are a meaningful part of the image."},{"tag":"ai/scene/beach","description":"Beach, shoreline, sand, or coastal recreation."},{"tag":"ai/scene/forest","description":"Forest or dense trees are prominent."},{"tag":"ai/scene/desert","description":"Desert or arid landscape is prominent."},{"tag":"ai/scene/snow","description":"Snow or icy winter setting is prominent."},{"tag":"ai/scene/city","description":"Urban city scene or skyline."},{"tag":"ai/scene/water","description":"Lake, river, ocean, pool, or other water scene."},{"tag":"ai/scene/sunset","description":"Sunset or sunrise is visually important."},{"tag":"ai/scene/indoors","description":"Primarily indoors."},{"tag":"ai/scene/outdoors","description":"Primarily outdoors."},{"tag":"ai/scene/restaurant","description":"Restaurant, cafe, bar, or dining venue."},{"tag":"ai/scene/home","description":"Home interior or private residence setting."},{"tag":"ai/scene/museum","description":"Museum or gallery setting."},{"tag":"ai/scene/architecture","description":"Architecture is a major visual subject."},{"tag":"ai/scene/landmark","description":"Well-known or famous landmark in the image."},{"tag":"ai/scene/landscape","description":"Broad scenic landscape or vista."}],"subject":[{"tag":"ai/subject/food","description":"Food or prepared drinks are a major subject."},{"tag":"ai/subject/art","description":"Artwork, sculpture, mural, or exhibit is a major subject."},{"tag":"ai/subject/animal","description":"Animal is visible and meaningful."},{"tag":"ai/subject/dog","description":"Dog is visible and meaningful."},{"tag":"ai/subject/cat","description":"Cat is visible and meaningful."},{"tag":"ai/subject/car","description":"Car or vehicle is a major subject."},{"tag":"ai/subject/building","description":"Building is a major subject."},{"tag":"ai/subject/flowers","description":"Flowers or decorative plants are a major subject."},{"tag":"ai/subject/sign","description":"Signage is a meaningful subject."},{"tag":"ai/subject/sports-equipment","description":"Sports equipment is visible and meaningful."}],"activity":[{"tag":"ai/activity/hiking","description":"Hiking, trail, or walking outdoors."},{"tag":"ai/activity/skiing","description":"Skiing, snowboarding, or ski-area activity."},{"tag":"ai/activity/swimming","description":"Swimming or pool/water recreation."},{"tag":"ai/activity/dining","description":"Dining, meal, restaurant table, or shared food moment."},{"tag":"ai/activity/travel","description":"Travel context such as airport, landmark, luggage, trip scene, or tourism."},{"tag":"ai/activity/party","description":"Party, celebration, or social gathering."},{"tag":"ai/activity/museum-visit","description":"Museum/gallery visit or viewing exhibits."},{"tag":"ai/activity/road-trip","description":"Road trip, scenic drive, car travel, or roadside stop."},{"tag":"ai/activity/wedding","description":"Wedding ceremony or reception."},{"tag":"ai/activity/birthday","description":"Birthday celebration — cake, candles, gifts, party for someone."},{"tag":"ai/activity/holiday-celebration","description":"Holiday celebration such as Christmas, Hanukkah, Thanksgiving, or New Year."},{"tag":"ai/activity/concert","description":"Concert, live music, theater, or stage performance."},{"tag":"ai/activity/sports-event","description":"Attending or playing an organized sports event or game."}],"people":[{"tag":"ai/people/none","description":"No people visible."},{"tag":"ai/people/one","description":"One person visible."},{"tag":"ai/people/couple","description":"Two people visible."},{"tag":"ai/people/group","description":"Three or more people visible."},{"tag":"ai/people/child-present","description":"At least one child appears present."}],"composition":[{"tag":"ai/composition/landscape","description":"Landscape orientation or landscape-style composition."},{"tag":"ai/composition/portrait","description":"Portrait orientation or portrait-style composition."},{"tag":"ai/composition/close-up","description":"Close-up view."},{"tag":"ai/composition/wide-shot","description":"Wide establishing shot."},{"tag":"ai/composition/selfie","description":"Selfie or selfie-like framing."}]},"thresholds":{"exclude":0.7,"semantic":0.75,"frame_worthy":0.78,"review_low":0.65,"privacy_review_low":0.45},"hard_exclusion_tags":["frame/never-show","ai/quality/blurry","ai/quality/low","ai/exclude/screenshot","ai/exclude/document","ai/exclude/receipt","ai/exclude/private","ai/exclude/text-heavy","ai/exclude/financial","ai/exclude/whiteboard","ai/exclude/low-quality"],"review":{"notes":["Buckets classify the AI opinion for the review queue; human decisions are a separate axis.","Buckets are evaluated by ascending priority; the fallback bucket catches everything else.","This section is review policy only: changing it never invalidates prior enrichment runs."],"buckets":[{"id":"candidates","label":"Candidates","description":"Frame-worthy with no exclusions. Most of these should be approved.","priority":2,"match":{"any_tags":["ai/quality/frame-worthy"]},"sort":"frame_worthy_score desc"},{"id":"should_review","label":"Should Review","description":"Neither clearly good nor excluded: borderline scores, privacy uncertainty, weak signal.","priority":3,"fallback":true,"sort":"frame_worthy_score desc"},{"id":"unlikely","label":"Unlikely","description":"Hard exclusions: screenshots, documents, blur, memes. Most of these should be rejected.","priority":1,"match":{"any_tag_prefixes":["ai/exclude/"],"any_hard_exclusions":true},"sort":"frame_worthy_score desc"}],"privacy_review_tags":["ai/exclude/private","ai/exclude/document","ai/exclude/receipt","ai/exclude/text-heavy","ai/exclude/financial","ai/exclude/whiteboard","ai/exclude/screenshot"]}}','2026-12-27T01:28:13.519Z');
INSERT INTO "enrich_profiles" VALUES('f9356714-364c-416d-949f-01de88541943','My profile','d6ad2958-85d8-4f45-9aac-8cf7f46285f7',0,1);
INSERT INTO "job_runs" VALUES(1,'Synthetic upgrade run','local_lmstudio','fixture-vision-model','v1','v1',1,'succeeded',NULL,'{"succeeded":1}','2024-01-01T10:01:00Z','2024-01-01T10:02:00Z',NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "latest_success" VALUES('fixture-asset-1',1,'fixture-vision-model','v1','2024-01-01T10:02:00Z','red barn',0.82,0.76,0,NULL);
INSERT INTO "manual_overrides" VALUES(1,'fixture-asset-1','frame/eligible','approve','synthetic fixture','2024-01-01T10:03:00Z');
INSERT INTO "manual_overrides" VALUES(2,'00000000-0000-0000-0000-000000000011','frame/decision','approve',NULL,'2026-12-27T01:28:14.015Z');
INSERT INTO "manual_overrides" VALUES(3,'00000000-0000-0000-0000-000000000012','frame/decision','approve',NULL,'2026-12-27T01:28:14.041Z');
INSERT INTO "pending_sync_jobs" VALUES(1,'decision','["fixture-asset-1"]','["frame/eligible"]','[]',1,NULL,'2024-01-01T10:03:00Z',NULL);
INSERT INTO "pending_sync_jobs" VALUES(2,'approve','["00000000-0000-0000-0000-000000000011"]','["frame/eligible"]','["frame/never-show","frame/reviewed"]',0,NULL,'2026-12-27T01:28:14.015Z',NULL);
INSERT INTO "pending_sync_jobs" VALUES(3,'approve','["00000000-0000-0000-0000-000000000012"]','["frame/eligible"]','["frame/never-show","frame/reviewed"]',0,NULL,'2026-12-27T01:28:14.041Z','2026-01-01');
INSERT INTO "processing_runs" VALUES(1,'fixture-asset-1','local_lmstudio','fixture-vision-model',NULL,'v1','v1','succeeded','2024-01-01T10:01:00Z','2024-01-01T10:02:00Z',NULL,NULL,'{"caption":"synthetic red barn in snow","short_caption":"red barn","tags":[{"tag":"ai/scene/snow","confidence":0.91}],"quality":{"frame_worthy_score":0.82,"aesthetic_score":0.76},"needs_review":false,"exclusion_reasons":[]}',NULL,NULL);
INSERT INTO "referee_groups" VALUES('fixture-group',2,1,'local_lmstudio','fixture-vision-model','2024-01-01T10:04:00Z',NULL);
INSERT INTO "referee_picks" VALUES('fixture-asset-1','fixture-group',1,1,'open','synthetic pick',NULL);
INSERT INTO "review_list" VALUES('fixture-asset-1','migration','2026-12-27T01:28:13.251Z');
INSERT INTO "review_list" VALUES('00000000-0000-0000-0000-000000000011','test','2026-12-27T01:28:14.012Z');
INSERT INTO "review_list" VALUES('00000000-0000-0000-0000-000000000012','test','2026-12-27T01:28:14.040Z');
CREATE INDEX idx_processing_runs_asset_id ON processing_runs(asset_id);
CREATE INDEX idx_processing_runs_status_asset ON processing_runs(status, asset_id, id);
CREATE INDEX idx_asset_tags_tag ON asset_tags(tag);
CREATE INDEX idx_caption_writeback_status ON caption_writeback(status);
CREATE INDEX idx_referee_picks_group ON referee_picks(group_key);
CREATE INDEX idx_activity_log_at ON activity_log(at DESC, id DESC);
CREATE INDEX idx_activity_log_category_at ON activity_log(category, at DESC, id DESC);
CREATE INDEX idx_activity_log_type_at ON activity_log(type, at DESC, id DESC);
CREATE INDEX idx_activity_log_provider_at ON activity_log(provider, at DESC, id DESC);
CREATE UNIQUE INDEX idx_enrich_profile_default ON enrich_profiles(is_default) WHERE is_default = 1;
CREATE INDEX idx_enrich_photo_timing_run ON enrich_photo_executions(timing_run_id, id);
CREATE INDEX idx_enrich_attempt_photo_id ON enrich_provider_attempts(photo_execution_id, id);
CREATE TRIGGER enrich_timing_delete_run AFTER DELETE ON enrich_timing_runs BEGIN
  DELETE FROM enrich_photo_executions WHERE timing_run_id = OLD.id;
END;
CREATE TRIGGER enrich_timing_delete_photo AFTER DELETE ON enrich_photo_executions BEGIN
  DELETE FROM enrich_provider_attempts WHERE photo_execution_id = OLD.id;
END;
CREATE INDEX idx_enrich_inventory_selection ON enrich_inventory(eligible, taken_at DESC, asset_id DESC);
CREATE INDEX idx_ai_tag_sync_pending ON ai_tag_sync(status, updated_at, asset_id);
CREATE INDEX idx_manual_overrides_asset_id ON manual_overrides(asset_id);
CREATE INDEX idx_job_runs_timing ON job_runs(timing_run_id);
CREATE INDEX idx_processing_runs_inference ON processing_runs(inference_id, status, asset_id);
CREATE INDEX idx_processing_runs_started_at ON processing_runs(started_at DESC, id DESC);
CREATE INDEX idx_processing_runs_provider_started_at ON processing_runs(provider, started_at DESC, id DESC);
CREATE INDEX idx_processing_runs_model_started_at ON processing_runs(model, started_at DESC, id DESC);
CREATE INDEX idx_manual_overrides_created_at ON manual_overrides(created_at DESC, id DESC);
CREATE INDEX idx_job_runs_finished_at ON job_runs(finished_at DESC, id DESC);
CREATE INDEX idx_referee_groups_refereed_at ON referee_groups(refereed_at DESC, group_key DESC);
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" VALUES('processing_runs',1);
INSERT INTO "sqlite_sequence" VALUES('pending_sync_jobs',3);
INSERT INTO "sqlite_sequence" VALUES('job_runs',1);
INSERT INTO "sqlite_sequence" VALUES('manual_overrides',3);
COMMIT;
PRAGMA user_version=12;
