# Teacher Cui 1.2.5: transient connection recovery

The existing shared recovery schedule stops after four attempts. A deterministic
regression reproduces this limit; no trace from the user's incident is available.
Desktop and Android now share a continuous schedule for recoverable disconnects.
The initial attempt is immediate, followed by exponential delays with deterministic
jitter, capped at 30 seconds. Provider cooldowns remain minimum delays. Counters
saturate rather than overflow; retries do not accumulate audio or spawn parallel
recovery tasks.

Existing lifecycle generation ownership, Stop/Pause cancellation, authorization
admission and terminal credential/configuration errors remain authoritative.
No new watchdog may restart a stopped session. No upstream wire protocol or
normal session-finished/final-caption drain behavior is changed. No offline audio
replay or guarantee of recovering subtitles spoken during an outage is added.

Release 1.2.5 retains 1.2.4 download progress and account/billing functionality.
Publish the new installer as latest without raising the global minimum version.
Automated outage scheduling and cancellation coverage are separate from real
network/provider/native audio acceptance; unexecuted acceptance is reported.
