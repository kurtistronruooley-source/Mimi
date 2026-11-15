# Admin usage cockpit

Admin-only read surface; no client changes or billing mutations. Reuse the
neutral admin styles, Segoe/YaHei typography, white tables, gray dividers and
teal online status. Ranked rows, not decorative charts, make account comparison
the primary interaction. Keep refresh in place and use 20-row pages.

Show today's and retained cumulative heartbeat-observed translation/connected
time, login/takeover counts, distinct successful login IPs, and per-IP frequency.
Today uses Asia/Shanghai. Usage follows existing usage_daily (366-day retention),
not billing or quota sums: these overlap and must never be added together.
Login statistics use audit (90-day retention), exclude failed attempts and admin
events. Multi-IP does not imply abuse. Offline/unreported time is not reconstructed.
Display the scope visibly and offer account/IP detail without secrets.

Use one read transaction per snapshot, deterministic ranking ties, authenticated
admin routes, no-store responses, and bounded IP detail. Refresh does not reset
search, ranking or pagination. No change to auth, translation or client updates.
