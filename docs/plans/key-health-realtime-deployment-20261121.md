# Realtime Key health deployment — 2026-11-21

- Source: d2825d4 with existing dirty authorization-service changes and the
  realtime-model probe fix; not a clean commit build.
- Deployed image: `sha256:98e900b660d919317199049675f0d1457bb90cad71ae267bef26ded1bbfc298e`.
- Previous image preserved as
  `teacher-cui-authorization:rollback-before-realtime-health-20261121`.
- Ran the previous container's pre-migration online SQLite backup and paired
  master-file backup before replacement. Private backups stay in the data mount.
- Only replaced `teacher-cui-authorization`; did not restart tunnels, other
  containers, clients, or change the client release policy.
- Schema migrated 5 → 7; account, Key and session counts were unchanged across
  replacement. Confirmed deployed JS contains the realtime model probe.
- Local health, public HTTPS health and public admin page returned HTTP 200.
- Verification: service typecheck, all 62 tests, local production build and
  container production build passed. Local WebSocket fixtures cover acceptance,
  configuration, errors, early disconnect and timeout.
- Limits: no production Key/audio inference was performed during deployment;
  session acceptance does not report remaining tokens. No new client package.

## Follow-up: bare FreeTierOnly rejection

- Production metadata investigation found `session.created` followed by a bare
  `AllocationQuota.FreeTierOnly` error and abnormal close 1006 on two Keys. The
  initial typed-error-only decoder missed the rejection. No audio was uploaded.
- Added bare-error decoding and FreeTierOnly classification, plus matching
  failure-code confirmation before quarantine. Regression tests reproduce the
  rejection-before-abnormal-close sequence and differing confirmation failures.
- All 64 backend tests, typecheck and production/container builds passed.
- Redeployed image
  `sha256:6e6fdd262ff536e24c92e65abaffb48581bae614d8d129232c2511e7d8f00b19`;
  previous image kept as `rollback-before-freetier-fix-20261121`, with another
  paired database/master backup before replacement.
- Authorized live recheck: six enabled Keys checked, four accepted configuration,
  two confirmed exhausted and disabled, zero warnings and zero sessions evicted.
  No audio inference or remaining-token balance query was performed.
