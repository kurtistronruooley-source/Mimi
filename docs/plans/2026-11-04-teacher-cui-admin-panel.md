# Teacher Cui admin account panel

Scope: authorization web/server only; preserve desktop, credentials, sessions,
release policy and dedicated tunnel. Back up the live database before deploy.

Design: retain Segoe UI / Microsoft YaHei, left-aligned neutral management table.
Use ink #171717, secondary #737373, canvas #f5f5f5, paper #ffffff,
border #e5e5e5 and existing online #156f62. No decorative motion. Account identity
and status lead a centered, viewport-bounded native dialog; metadata and compact
actions sit above a separately scrollable history. Narrow screens stack fields.
The list must not shrink when a record is opened. Keep existing confirmations
and one-time generated-password handoff in a nested native dialog, with feedback
in the active dialog and keyboard dismissal/focus restoration.

Add optional ownerName (所属姓名, trimmed, max80 Unicode code points, no control
characters), independent from login username. Existing rows get empty names via
additive idempotent SQLite migration. Only authenticated/CSRF-checked admin
create/update/list/search expose this metadata; it does not change authorization,
passwords or sessions. Audit records the action, not the name.

Reproduced: refreshing the account list triggers a detail-history effect which
first deletes all history DOM and then fetches it again. Under an800ms response
delay a MutationObserver proves the empty interval and lost reading position.
Keep30-second polling, but preserve prior successful data while fetching; detail
loading has its own request lifetime, independent from account-array identity.
Bound requests, reject stale completions and avoid overlapping refreshes. Search
the loaded list locally, while server search also supports names. Do not reset
drafts, focus, scroll, history filter or modal on ordinary polling.

Verify migration/reopen/legacy rows, name validation/search/escaping and session
continuity; browser regression for manual/automatic refresh, delayed failures,
history scroll, nested editing, name drafts, Escape/focus and520px layout.
Use disposable loopback preview for deterministic UI regression, then deploy
and verify real HTTPS assets/health without editing existing student accounts.
Do not label UI fixtures as real client/provider acceptance.
