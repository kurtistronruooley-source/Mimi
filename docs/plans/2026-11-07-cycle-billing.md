# Teacher Cui manual cycle billing

Accepted: per-account daily quota (unchanged default) or manual-cycle billing.
Billing counts active translation once across both inputs, including silence,
excluding pause/stop/suspend. Price is integer CNY cents/hour, fixed per cycle;
changes affect only the next cycle. No payment processing or automatic closure.
The default price is CNY 2/hour (200 cents); never overwrite explicit prices.
Client shows time only in General, never prices or overlay additions.

Protocol version 1, minimum desktop 1.2.4 for billing accounts only. Native
monotonic time produces immutable sequenced intervals, encrypted per-account
DPAPI journal, durable before transmission. A bounded prefix is uploaded at
login/heartbeat/logout; contiguous acknowledgements retire only durable receipts.
Server unions intervals across meters, clips them to server-created cycle
boundaries, and computes money with integer arithmetic. Late uploads revise
archived cycles with an audit record, never move old time into a new cycle.
No audio, captions, keys or tokens enter the journal or billing tables.

Reset/configuration use expected revision plus idempotent operation UUID and
administrator CSRF protection. Reset archives, does not delete or mark paid.
Switching away archives; switching back opens a fresh cycle. Reject switching
while a legacy session remains, or when no compatible installer is published.
Existing offline sessions cannot be remotely stopped: sync and archive amounts
are provisional, including when the last heartbeat says stopped. Client reports
are not tamper-proof or provider invoices. Offline restart still requires login.

Unacknowledged intervals are bounded; capacity/storage failure stops capture
with a recovery error rather than discarding billable time. Suspend gaps are
excluded, not truncated into billable wall time. Account expiry caps intervals.
Production accounts and update policy are not modified during implementation.

Verification: server interval/reset/retry/late-report/mode/API regressions;
native journal/checkpoint/ack/clock/pause/suspend tests; UI preview then frontend
and native checks. Two-physical-PC and installed-upgrade acceptance must be
reported separately; a fixture is not live-service or physical-PC proof.
