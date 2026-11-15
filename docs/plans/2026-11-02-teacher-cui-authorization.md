# Teacher Cui 1.1.0 account authorization

2026-11-02 latest owner correction (1.1.2): an authenticated running client must
not stop when this PC/authority is offline, regardless of outage duration. This
supersedes the original five-minute grace policy below. Retain only the existing
in-memory login/token and last server-confirmed expiry, measured monotonically;
never extend expiry, auto-login, start capture or persist a session token. Resume
normal heartbeats without restarting translation when authority returns. Only
explicit known denial/update results invalidate login, not generic failures.
Server last_seen controls online presence/usage, not token validity; a stale
session still requires explicit takeover. Server-side expiry, logout, reset,
disable and takeover remain enforced on recovery. Offline revocation, password
reset, shortened expiry and forced-update policy cannot propagate until the
authority is reachable. A renewal cannot extend a client's stale known expiry
while disconnected. New login/relaunch still requires the authority; customer
network/Alibaba availability is a separate requirement. Keep minimum release
policy as found, recommending 1.1.2 without silently forcing another upgrade.

2026-11-02 latest scope: user subsequently requested opt-in saved passwords in the
client, custom passwords >=8 characters and generated passwords exactly 8 chars.
Do not add first-login forced change. Release 1.1.1 updates student UI, native and
server policy to 8–128; existing administrator policy/password stays unchanged.
Student creation supports custom passwords or server-generated
8-character CSPRNG passwords (48 bits); reset always generates a new password
and revokes sessions/takeovers. Authenticated mutation replies show the password
once with copy/send-to-customer instructions; lists/audits/storage contain no
plaintext. The result dialog can hide on blur and reveal explicitly again until
acknowledged, then discard its memory. A failed copy leaves manual selection
available. No automatic customer messaging or persistent plaintext password list.
Keep the established neutral palette/type/layout and compact modal; account,
password and handoff confirmation stay left aligned with right-aligned actions.

Saved passwords default off, use a dedicated Windows DPAPI/private-ACL/atomic
store separate from preferences and provider keys. Only username/presence is
frontend-visible; decryption happens only for explicit login. Tokens stay in
process memory. Cancel saving deletes even damaged ciphertext; password changes
clear old saved values. Still show login on process launch, never auto-start
capture. Initial-login forced password changes are not part of this version.
Check existing guardian/logon-start task and isolated container/Tunnel; Docker
Desktop remains a Windows-user-logon dependency, not a pre-logon system service.

2026-11-02 owner-approved adjustment: administrator setup/login accepts 9–128
characters, while student creation/reset and native client policy remain 12–128.
Initialize the deployment's `admin` account with the owner's supplied password
through the one-use setup API, not a universal default, source constant, environment
variable, or direct database bypass. Store only the existing Argon2id hash.

Accepted user plan: every process launch requires password login; minimizing or
reopening a retained window does not. No IP/device binding. One active account
session, with explicit takeover. Server checks every 30s; the original 300s
network grace is superseded by the 1.1.2 correction above.
Revocation gates all native start/resume/recovery paths and stops capture.

License authority is a new isolated Fastify/SQLite service, not a provider proxy.
Audio and provider protocols remain unchanged; the existing embedded key policy
remains. This controls cooperative clients only, not patched/old installations
or provider bills. No claim of tamper-proof enforcement or exact cloud usage.

Native tokens and takeover challenges live in Rust memory only. Native HTTPS
uses a fixed origin and refuses redirects. Passwords are not persisted unless
the user explicitly enables the separate DPAPI password store above. Server
stores Argon2id hashes and SHA-256 hashes of random 256-bit tokens. Concurrent
takeover is transactional, challenges are one-use/60s and bound to the old token.
Session state updates carry generations so delayed responses cannot restore a
revoked or newer login. Native expiry uses monotonic elapsed time plus
the server timestamp; user clock rollback cannot extend authorization.

UI direction (frontend-design): preserve the original neutral product: white
#FFFFFF, canvas #F5F5F5, ink #171717, muted #737373, line #E5E5E5; teal #4FD1C5
only in the TC mark and real status. Existing UI font with Microsoft YaHei/Segoe
UI fallbacks; 24px login heading, 14px forms, compact 36px actions. Left-aligned
single login form; admin uses a wide account table and a detail panel rather
than a decorative dashboard. Keyboard/focus, error and takeover states remain
visible. No provider/subtitle restyling or public product website is introduced.

Deployment: Docker service bound to 127.0.0.1:18460, private persistent data at
E:/TeacherCuiAuth/data. User-selected public origin https://zhushou.aiemail.xin;
verify actual Cloudflare routing before adding anything. Do not replace existing
services/routes. No default admin password, no secrets in env/logs/Git. A local
bootstrap CLI generates a private one-use administrator setup code; interactive
setup sets the actual password. Backups require SQLite's snapshot API and private
storage; do not copy an active WAL database alone. Current PC availability is an
explicit limitation. Public auth and admin replies are no-store, with CSRF and
secure HTTP-only admin cookies. No media or caption data enters this service.

Actual deployment uses a dedicated tunnel `teacher-cui-zhushou` rather than
editing/restarting the existing shared tunnel, preserving its routes and process.
The guardian runs at current-user logon, with the existing Docker Desktop startup
entry; pre-logon machine service availability is not claimed.

Admin can view online/offline status and historical login IPs and edit expiry
in either direction. Releases are immutable versioned EXEs (64MiB cap); metadata
comes only from the fixed HTTPS authority. Native downloads check bounded size
and SHA-256, rehash before execution, and require explicit download/install clicks.
Policy defines latest/minimum versions and gates login, takeover, heartbeat and
native session admission. Old 1.0.x clients are outside this mechanism. Mandatory
update is authorization policy, not an arbitrary remote command or silent install.

Deliver unsigned 1.1.0 NSIS + SHA-256, deployment files and operator guide.
Verify native lifecycle, server security/races, UI preview then full checks.
Record two-physical-computer/native audio acceptance as pending if unavailable;
do not pass simulated clients off as two computers or initiate paid audio probes.
