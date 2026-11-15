# Default daily quota: 90 minutes

Owner requested 90 minutes for default student accounts, explicitly excluding
all individually adjusted limits. New-account API and admin form limit defaults
become 90; no client package or update policy changes. Owner subsequently
explicitly required keeping the client notice about a 60-minute default exactly
unchanged, independently of the actual 90-minute allowance.

Apply to existing records only through the explicit operator command
`quota-default-90`, after a consistent private database/master backup. An
immediate transaction selects only student accounts still at 60 minutes with
neither an `admin_quota` audit nor a successful `admin_account_quota` activity.
Thus an individually adjusted 60-minute limit also remains untouched. Preserve
other limits, admin accounts, custom notices, notifications, usage, sessions,
credentials, expiration and release policy. Never change quota notices or account
notifications as part of this operation. Log each update without secrets. Never rerun this
as a startup migration; retained records without historical adjustment evidence
cannot establish edits that predate logging.

Verify omission defaults, explicit creation overrides, individually edited 60,
other custom limits, failed-only history, notice preservation, repeat safety,
usage/session preservation, production counts and unchanged protected data.
