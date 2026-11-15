# Teacher Cui administrator activity log

Owner explicitly restricted this iteration to the authorization service and web
admin; do not change desktop binaries, client protocol or minimum version.
Existing clients provide server-visible login/takeover/logout/password requests,
heartbeats, audio-source/translating state and versions. A changed heartbeat is
an observation, not proof of an exact local click or local error. No offline
event replay or retrospective reconstruction is claimed.

Owner follow-up: suppress only successful unchanged heartbeat records. Continue
processing heartbeats for authorization, presence and usage. Preserve heartbeat
failures and source changes; translating false-to-true and true-to-false have
explicit start/stop actions. These are observed state transitions, not exact
local click events; short transitions between heartbeats may be unobserved.
Existing heartbeat history is retained, not deleted. Idle pool releases create
one system event per retired session without recording credentials/token hashes.

Add an additive schema-4 activity table separate from legacy per-account login
history. Request hooks record completed known API requests including denials,
operator versus target, server time, validated IP, status, allowlisted reason,
bounded duration, version and strictly selected numeric/enum metadata. Never log
raw URLs/query strings, headers, request/response bodies, passwords, tokens,
credential pairs, audio or captions. No unrestricted extra metadata or public
log API. Public IP is the existing trusted Tunnel header; non-Tunnel deployments
ignore that header. Login failures are explicitly attempted identities.

Authenticated administrator-only query uses bounded 50-row descending sequence
cursors, account/IP/category/result/time filters, no raw SQL or bulk export.
Existing historical login records stay in account details; this log starts on
deployment. Retain up to 90 days and 200,000 rows. Logging failures do not stop
licensed audio usage; the admin response surfaces a sanitized write-status flag.

Follow frontend-design using the existing neutral white/gray UI and system font:
one compact filter toolbar, readable tabular records, a shared details dialog,
right-aligned pagination. Optional 30-second refresh only on the newest page;
pause during details/hidden views so reading old pages does not jump. Cancel
stale reads on navigation/filter changes; preserve drafts and expose failures.

Back up SQLite and master before service-only rollout; preserve existing
accounts, leases, Key pairs, Tunnel and update policy. Validate with isolated
protocol tests, browser preview and real authenticated HTTPS read probe, without
provider audio or paid translation calls. Do not overwrite published installers.
