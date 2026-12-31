# Independent 30M shape tags (1.3.8 candidate)

This candidate changes only Pattern Lab. It does not modify raw captures,
capture/case IDs, playback, existing A–L taxonomy, collection buckets,
source fields, authentication, or IndexedDB schema version.

- Optional `shape_30m: {version:1,status:"manual"|"pending",tags:[...]}`
  on 30m cases only. Missing means no change; a manual object with empty tags
  explicitly clears the selection. A bare array or null is invalid.
- The separate editor saves only this field and uses a transactional
  compare-and-set against the displayed selection. The legacy metadata form
  does not write it. Pending suggestions require explicit user confirmation;
  an imported pending value cannot overwrite a manual value.
- Filters use OR within 30M tags, AND with existing filters/buckets.
  Pending tags are not matched as confirmed tags. No auto-classification,
  data migration, or RAVE sample data is included.
- New clients restore unknown-field omissions in old-client child revisions
  from retained immutable parents, for account and Drive sync. Divergent
  parents and missing ancestors in tagged histories are blocked rather than
  guessed. A legacy client itself will not display the new field.
- Existing revision identifiers, server transaction and post-write
  verification paths are unchanged. Do not compact revisions needed for
  inheritance. A Gateway that strips this field AND discards ancestors
  cannot safely support this candidate.

## Acceptance and release gate

Run from this directory:
```
node tests/test_pattern_lab_core.cjs
node tests/volume-impact.test.cjs
node tests/test_account_sync.cjs
```
All passed in isolated execution (24 multi-device cases including new 30M
create, edit, clear, reload, stale editor, old-child omission and conflict;
Drive ancestor resolution is unit-level only). Browser test:
serve the repository root via `python -m http.server 8765 --bind 127.0.0.1`
then `CHROMIUM_PATH=/path/to/chromium node tests/test_shape30_ui.cjs`
with Playwright available. It uses synthetic bars and blocks external requests.
In the current executor this could not run: Chromium executable missing
(exit 127). Actual phone layout, authenticated full Drive round-trip, real
private replay, and live Gateway handling of new revision fields are NOT
verified. Do not merge/deploy until these gates pass. In particular, verify
Gateway allowlist, update/repair/reconcile/restore/ETag handling and retention
of immutable ancestry. Do not alter authentication or production data for
this test. Rollback: leave main unchanged, delete/abandon this isolated branch.
