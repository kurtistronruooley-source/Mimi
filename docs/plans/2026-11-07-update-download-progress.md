# Teacher Cui 1.2.4 download progress

Keep version 1.2.4. Native download reports received/written bytes and the
validated release size through a request-scoped Tauri Channel. Emit initial,
throttled (100ms), verification and successful completion states; never report
hash verification as complete merely because all bytes arrived. Preserve the
bounded stream, SHA-256 validation, temporary-file cleanup and explicit separate
install click. Do not transmit credentials, URLs or file paths in progress.

The shared ClientUpdate component covers both mandatory login updates and
optional account settings updates. Show a native progress element, percentage,
received/total MB, verification and retryable errors in place. Discard callbacks
from finished attempts and unmounted views. A same-version rebuild must be
installed manually by existing 1.2.4 clients; older clients cannot gain this
new progress UI before updating. Preserve minimum-version policy when replacing
the published package.
