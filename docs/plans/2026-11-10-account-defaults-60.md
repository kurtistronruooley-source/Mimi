# Account defaults and explicit quota reset

- New student accounts default to 60 minutes/day and three calendar months from creation (Beijing time, month-end clamped). Explicit administrator overrides remain available.
- Explicit operator `quota-all-daily-60` resets all student daily-mode quotas, including customized values, to 60. Billing-mode accounts and administrators remain unchanged.
- Preserve expiry of existing accounts, usage, sessions, notices and billing ledgers. Record each changed quota; repeat operation is idempotent. No startup bulk migration.
- Back up database and key-pool master before deployment. Only restart authorization service; no client package, Tunnel or other service changes.

## Deployment verification

- 2026-11-10: deployed authorization image `47b164e239ab4d7a6533f5dfc3066108fb8581948bf0ea151f4a73f0e848999e`.
- Explicit operator result: 40 daily accounts, 39 changed, 1 already 60; 3 billing accounts preserved.
- Typecheck, production build and all 52 service tests passed. Calendar month-end/leap-year defaults and idempotent daily reset covered.
- Compared live account fields and prior billing records against private pre-deployment backup: preserved except requested daily limits; daily usage not cleared. New live reports continued during verification.
- Loopback health and public admin page returned HTTP 200. No client package, updater policy or Tunnel changes. No browser interaction acceptance performed for the default-filled create form.
