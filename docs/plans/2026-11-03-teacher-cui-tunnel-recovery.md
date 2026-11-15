# Teacher Cui isolated tunnel recovery

User approved recovery of the existing dedicated authorization tunnel after 1033,
and prevention of the same undetected failure. Preserve other tunnels/containers,
database, release policies, credentials, system DNS, Clash and security settings.

Observed baseline: native authorization health OK; cloudflared process present
but zero HA connections, ready503 and public530; repeated QUIC timeouts through
the existing proxy route. A second connector on HTTP2 restored the same site.
Persist HTTP2/IPv4 and dedicated loopback metrics127.0.0.1:20244 in guardian launch
arguments; do not rewrite private tunnel credentials/config or globally bypass
the proxy. This is recovery evidence, not proof that Fake-IP always breaks QUIC.

Every15-second cycle probes connector ready and positive HA connections. A new
process has90-second startup grace; three consecutive failed probes restart only
this exact-config connector with120-second minimum retry spacing. Missing process
also uses backoff. Revalidate PID, executable and exact config before stop. Tunnel
checks run independently of Docker, whose CLI gets bounded timeouts. Public health
is sampled every60s and logged, but public-only failures never blindly restart
healthy services. Local service recovery remains separately bounded.

Keep bounded content-free events and atomic guardian-status JSON privately on
the host; no request bodies, passwords, tokens or user data. Existing at-logon
task gets explicit owned-task update and five-minute scheduler backstop using
IgnoreNew, not duplicate processes. Docker Desktop still requires user logon.
No claim of uninterrupted external network/Cloudflare availability. Verify
restoration, live process-loss recovery, alive-but-unhealthy decision path,
restart backoff and isolation. Do not initiate audio/paid tests for this change.
