# Dedicated authorization connector transport fallback

Update: owner requested matching the working daka connector. Production now
uses cloudflared default transport/address selection (no --protocol or
--edge-ip-version override), retaining the dedicated config, tunnel name and
loopback metrics port. Backoff, isolation and health checks remain. Earlier
explicit transport rotation below records the superseded investigation design;
it is not the current deployment default. No global proxy/DNS changes authorized.

Owner requested automatic reconnect after another public1033. Baseline local
health/admin200 while public530/1033 and connector ready503, with repeated
HTTP2 TLS-handshake EOF despite the existing guardian restarting it. A live
process alone is not connectivity. No evidence yet whether ISP/proxy/edge is
the underlying cause; avoid changing global proxy/DNS/security or unrelated
connectors, containers, user accounts and update policy.

Extend existing exact-config guardian, do not add a competing daemon. Probe
local ready+HA connections each cycle (15-second sleep plus bounded probes).
Keep90-second startup grace and three consecutive failures. Alternate HTTP2
and QUIC on failed reconnect, with minimum120/240/480/600-second retry spacing;
healthy readiness resets backoff and preserves the working transport. Observe
an existing connector's explicit protocol after a guardian restart.

Public health checked every60s: two confirmed Cloudflare530/1033 responses
also mark the connector unhealthy, subject to the same grace/threshold/backoff.
Generic public timeouts/errors alone never restart healthy services. Backend
container health remains separately controlled. Exact config/executable/PID
revalidated before stop, no private config or credential edits. Named guardian
mutex, existing task logon/five-minute backstop and IgnoreNew remain.

Keep content-free rotating events and private status fields for protocol/retry
count/readiness/public1033 count. Logs use tunnel-connector filenames since
transport is no longer alwaysHTTP2. Tests must fail before fallback code, then
cover rotation/cooldown/healthy reset/existing-protocol/isolation/1033 filtering.
Validate deployed task and live endpoint recovery; if both transports remain
unreachable, report active retries and external-network limitation rather than
claiming guaranteed availability. No client rebuild or paid audio tests needed.
