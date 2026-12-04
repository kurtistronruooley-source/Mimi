# Translation Key health uses the realtime translation model

The authorization server probes `qwen3.8-livetranslate-flash-realtime` on the
Key's Beijing workspace WebSocket endpoint, matching the desktop LiveTranslate
model. The old `qwen-mt-lite` chat probe cannot establish realtime model access
or quota and must not be used as a proxy for it.

Wait for `session.created`, send a text-output translation configuration, then
require `session.updated`. Upload no audio or classroom text. Bound duration and
frame size, close every socket, disable redirects, and keep credentials and raw
responses out of logs. Session acceptance only establishes configuration access
at that moment; it neither returns remaining tokens nor proves audio inference.

Recognize bare `code/message/request_id` regional errors as well as typed errors.
`AllocationQuota.FreeTierOnly` means exhausted free quota with paid usage blocked.
Require matching sanitized failure codes on both probes before quarantine; a
following abnormal close must not overwrite an already observed rejection.

Keep staggered scheduling and confirmation before quarantine. Network errors,
timeouts, malformed replies and ambiguous failures only warn. Tests use local
WebSocket servers, never production credentials. No live deployment or client
package is part of this change.

The small `ws` server dependency is required because Node's built-in WebSocket
does not expose the Authorization-header option required by this provider.
