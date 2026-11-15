# Teacher Cui daily account quota

Owner confirmed: default 60 minutes per Beijing calendar day, configurable per
account. Count session-enabled wall time including silence; pause/stop do not
count, dual input counts once. Exhaustion stops capture/translation without
logging out. Midnight or an administrator increase allows explicit start again,
never automatic capture. Client shows remaining time and the administrator's
editable quota explanation/account notice. Default explanation: model fees are
expensive and the default daily allowance is 60 minutes.

Implement as the custom desktop authorization adapter, not provider/subtitle
runtime policy. Android has no Teacher Cui account adapter; this feature does not
claim Android availability or alter shared speech/translation behavior.

Server stores per-account limits/notices and monotonic per-installation/day
cumulative usage high-water marks. Repeated or reordered reports only add the
positive difference, transactionally. Password login reconciles the local report
before returning today's quota; takeover never resets server usage. Server-day
calculation uses UTC milliseconds plus eight hours, not server locale. Permit
only current/previous-day numeric reports with bounded size; no content/tokens.

Native adapter uses server-anchored monotonic time, not the editable system wall
clock. Keep at most two days of usage per local account in a separate current-user
DPAPI store (private ACLs, atomic replacement/read-back). Persist usage checkpoints
while translating and on transitions; failed persistence blocks further capture
until storage recovers. Offline translation consumes the known budget locally.
Restart still requires online login and reconciles the durable counter. Normal
stop/logout sends a final cumulative report; crash checkpoint precision is bounded
by the one-second monitor, not claimed to be exact billing. Cross-machine offline
takeover cannot be made globally strict without continuous authority/escrow: an
unreachable former client still holds its Key and last budget. Normal clients
reconcile when reachable; do not promise unbreakable client or provider quotas.

Admin form: same white/gray tokens, existing font and modal, left-aligned labels,
compact right-aligned save. Quota accepts 0–1440 whole minutes (0 blocks translation
but permits account login). Existing accounts migrate to 60 minutes. Separate
actual limit/remaining fields from editable explanation so text cannot change
enforcement. Account notices are persistent user-requested content, plain text,
bounded to 300 characters; no HTML. Sync on login/30-second heartbeat, keep last
received values while authority is offline. Never restore capture automatically.

Ship new immutable 1.2.2 client and service artifacts. Do not force minimum-version
policy or publish an installer until verified; old clients cannot show/enforce
native quotas and remain explicitly outside full acceptance until upgraded.
Back up production SQLite/master before server migration; preserve keys, accounts,
passwords, existing sessions and release policy. Real audio/cross-device tests
require bounded authorization; unit/browser previews are not that evidence.
