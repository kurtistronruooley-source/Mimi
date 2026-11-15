# Teacher Cui 1.2.0: login-issued provider credentials

Accepted owner scope: no provider key in the installer. Every process launch
requires online password login. Issue one provider credential with the successful
login/takeover response, never on heartbeat. Native Rust saves it using the
existing current-user DPAPI/private ACL/atomic store. Frontend gets only status;
no reveal/copy/export. Cached credentials cannot authorize an offline relaunch.
An authenticated running client retains its credential through authority outages,
subject to its existing monotonic account expiry and explicit denial policy.

Each key has capacity 1–5, default 5. Count occupied sessions, not 75-second
presence. Logout, normal exit, expiry, disable/revoke release the reservation;
missing heartbeat for strictly over 30 minutes now releases pooled reservations
and invalidates their sessions (owner follow-up). Startup, minute maintenance and
request-time cleanup apply the same immediate transaction. Late heartbeats cannot
revive a released lease; legacy sessions without pool leases are unchanged.
Admin can also revoke an offline reservation explicitly.
Takeover replaces the old reservation transactionally. An offline old client may
still call Alibaba: reservations are cooperative accounting, not a provider quota.
Dual-source capture remains two independent provider connections per account.

After an authority outage longer than 30 minutes, pooled clients may need online
login on recovery. While unreachable they may still call Alibaba until account
expiry. Neither automatic release nor server revocation erases an issued Key.

Admin key pool retains the neutral existing table/modal style: white #FFFFFF,
canvas #F5F5F5, ink #171717, muted #737373, borders #E5E5E5, existing UI font,
left-aligned labels and compact right-aligned actions. Separate occupancy and
online counts; masked inputs, no plaintext read route. Add/replace credentials,
edit labels/capacity, pause allocation, inspect/release leases, delete only when
unoccupied. Owner rejected the first wide seven-column preview as cluttered. Replace it
with three aligned zones: identity/status/version, occupancy/online, compact
actions. No horizontal scrolling at desktop widths; narrow rows stack actions.
Replacement increases version; current clients retain their received
version until the next login, with no background credential resend.

Server AES-256-GCM encryption binds ciphertext to key ID/version. Master key is
a private separately backed-up file, not the SQLite database, environment or Git.
Missing/damaged master or ciphertext fails closed. Deduplicate with keyed HMAC.
Never put plaintext credentials, full workspace, password or token in diagnostics.
Database immediate transactions serialize capacity checks and session issuance.
No automatic provider retries, failover or paid connection tests.

Release order: implement and preview, regressions and native build, configure a
usable pool, verify new client login/receive/exit, register immutable installer and
verify public checksum/download, then publish latest/minimum 1.2.0. Do not gate
existing users before a usable release exists. Old unlicensed clients cannot be
controlled by this policy. Server/network-offline clients receive mandatory update
on authority recovery; no silent installer execution or security-setting changes.

Acceptance: allocation races, sixth user, multiple keys, offline occupancy,
takeover rollback, replacement/version isolation, expiry/renewal and revocation,
missing/corrupt encryption material, CSRF/admin isolation, no-secret listing,
native no-bundle build, credential provisioning before authentication, restart
online gate, normal-exit release, install/update coexistence and real deployment.
Record actual verification separately; live API/audio tests require a bounded
explicit authorization and cannot be inferred from this implementation task.

Owner follow-up (1.2.1): retire the managed provider Key/workspace on every cold
process launch, including upgrades retaining preferences. Login must provision
the new pair before authorization; never reuse a bundled or cached old pair.
Keep preferences, saved login password and unrelated custom profiles intact.
Hide Models/Services, its picker and indirect navigation in the managed client.
Remove GitHub feedback UI and its IPC permission, plus the persistent upstream
version/manual-update row. Preserve upstream copyright/MIT and third-party
notices as installed resources, with OPEN_SOURCE_NOTICE.txt. Account licensing
and open-source attribution remain distinct. Publish an immutable 1.2.1 rather
than replacing already registered 1.2.0 bytes; enforce only after validation.

## Admin credential identification follow-up

The owner needs to identify which Key/workspace pair each pool entry contains.
Admin-only list responses now include server-generated `keyMask` and
`workspaceMask`: bounded prefixes/suffixes with at least four concealed
characters. Short identifiers remain masked, and damaged ciphertext shows an
unavailable label without preventing management of the row. No full credential
reveal route is added. The list, editor and lease dialog share the same hint
component; replacement fields remain blank. This is a backend-only deployment;
client issuance, capacity, versioning and updater policy are unchanged.
