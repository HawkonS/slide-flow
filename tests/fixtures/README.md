# Application contract baseline

`application_routes.json` and `application_openapi.json` were last reviewed and
updated on 2026-12-16 from `app.main.app`. The capture imported the application
but did not enter its startup/lifespan or initialize the live database.

The baseline contains 249 registered routes (247 HTTP, one WebSocket and one
static mount) and 203 OpenAPI paths. It includes the reviewed setup,
password-reset, paginated user management, bounded user search, managed user
avatar, resource-share, renderer-font-task, renderer batch-source and bounded log-tail contracts,
plus persistent system-upgrade status.

`tests/test_application_architecture.py` checks endpoint paths, methods, names,
parameters, request/response models and ordering-sensitive routes against these
fixtures. Application branding is configurable and is excluded from the
contract comparison. Only update these fixtures for an intentional, reviewed
public API change; do not regenerate them just to make a refactor pass.

The PWA contract review adds authenticated offline manifests and version-pinned binary assets, plus the root service-worker and web-manifest routes. The legacy offline-package route retains its public signature and returns 410; its password-hash export has been retired.

The incremental-rendering review adds the authenticated progress receipt route,
the optional `include_source` URL request flag, and the optional `worker_attempt`
preview query parameter. These three OpenAPI additions were checked individually;
no existing route was removed.

`schema_v23.sql` freezes the legacy business-table schema used by isolated
database-upgrade tests. It contains schema definitions, not production data,
and the upgrade tests do not require Git or access to a running deployment.

The scene-defaults review adds GET/PATCH `/api/admin/tag-defaults` and the
`TagDefaultChange` / `TagDefaultsPayload` request models. Legacy default-filter
routes remain compatible; database schema 28 migrates their settings only to
the resource list, resource management, and user list scenes.

The show-detail version review adds the optional `version` parameter to GET
`/api/shows/{show_id}`: `latest` resolves the newest record in the same series,
and a positive version number resolves that version. Omitting the parameter
retains the exact-record behavior used by playback and iteration callers.
Permission checks apply to the resolved record. Only this operation's OpenAPI
parameters were updated; no route or schema was added.

The resource-detail navigation review adds GET `/api/resources/{resource_id}/neighbors`.
It accepts the resource list's filters and sort order and returns only adjacent
visible, non-deleted resources, plus the current position in that filtered list.
Only this route and its OpenAPI operation were added to the fixtures.

The notification-center review adds GET `/api/me/notifications`, GET
`/api/me/notifications/unread-count`, POST
`/api/me/notifications/{notification_id}/read`, DELETE
`/api/me/notifications/{notification_id}/read` and POST
`/api/me/notifications/read-all`. Notifications are derived from the current
user's terminal tasks and do not add a task write hook or copy task state.

The import-session lifetime review adds POST
`/api/resource-import/{session_id}/touch`, which renews an open wizard session
and reports the current deadline so the page can explain it. GET
`/api/resource-import/{session_id}/result` keeps its parametrization but may now
answer `expired` when neither a commit receipt nor a live session remains, which
lets the recovery screen clear its pointer instead of asking the operator to
keep guessing. Only this route was added; no existing route or model changed.

The show-merge review adds POST `/api/shows/{show_id}/merge` and the
`ShowMergePayload` model. It copies the source series' latest page composition
into a new target version, then deletes the source series and its share links.
The target keeps its own name, owner, permissions and tags. No existing route
or model changed.

The resource-merge review adds POST `/api/resources/{resource_id}/merge` and the
`ResourceMergePayload` model. It moves every source version, including archived
ones, into the target resource, remaps show pages and show remarks, transfers
share links and pins, then removes the source resource. The target keeps its own
name, permissions and tags. No existing route or model changed.

The standard-show ordering review adds GET `/api/shows/standard-order` and PUT
`/api/admin/shows/standard-order`, plus the `ShowOrderGroupPayload` and
`ShowStandardOrderPayload` models. The standard-show list sort also accepts
`custom_asc` and `custom_desc`; existing sort options and defaults are unchanged.

The AI-tagging fast-mode review adds the optional `disable_thinking` flag to
the model connection create/patch payloads and serialized connections; existing
connections default to off. When enabled, vision completion requests include
`enable_thinking=false` so reasoning-capable providers can return the tagging
JSON without a hidden reasoning pass. No routes were added or removed.

The title-sync rename review adds POST
`/api/resources/{resource_id}/title-sync/preview` and POST
`/api/resources/{resource_id}/title-sync/{session_id}/commit`, plus the
`TitleSyncPreviewPayload` model. The preview payload accepts an optional
`template_id` to add a title placeholder from a standard template when the
slide has none. The commit endpoint reuses the existing `MetadataPayload` and
the resource-import session/preview stream without changing any existing route
or model.

The reliable-download review adds GET `/api/downloads/{task_id}/status`, an
authenticated, path-free snapshot that reconciles missed task events. It uses
the file endpoint's owner/admin and live-session checks; no existing route or
model changed.

The resource bulk-download review adds POST `/api/resources/bulk-download`,
POST `/api/resources/bulk-summary`, the `ResourceBulkDownloadPayload` model and
the `ResourceBulkSummaryPayload` model. The download defaults to merging the
selected current versions into one PPTX in request order, with optional
embedded fonts or a PPT-plus-fonts archive. `mode=separate` keeps the existing
per-page ZIP downloads, including PNG at the requested resolution. The summary
endpoint returns the selected names and current version numbers in request
order so the UI can confirm and reorder the merge. GET `/api/resources/ids`
now follows the requested list sort order for select-all; its response shape is
unchanged.

The page-title extraction review adds GET `/api/resources/{resource_id}/page-title`.
It reads the current version's single-page PPT, requires management permission,
and returns the same inferred visible title used by import. It never modifies
the resource, its versions or its stored files. No existing route or model
changed.

The administrator material-library browsing review adds GET and PUT
`/api/user/library-visibility` plus the `LibraryVisibilityPayload` model. The
resource list, resource IDs, resource neighbors and show list accept an optional
`library` flag: administrator requests with `library=true` apply their saved
account preference, while other callers, standard shows and administrative
surfaces retain existing behavior. No existing route was removed or model
changed.

Operations administrators use the same preference endpoints and material
management permission checks as system administrators. Their saved `all` mode
includes all material in library lists; their library lists return to ordinary
visibility in `self` mode. Management pages and selectors show the full
manageable set, while system-only configuration and upgrade endpoints remain
restricted to system administrators.

The personal year-in-review review adds GET `/api/me/year-in-review/{year}`.
It returns read-only aggregates for the signed-in user only, with explicit
time windows and a snapshot marker wherever history does not exist. It adds no
writes, migrations, instrumentation or changes to existing routes.
