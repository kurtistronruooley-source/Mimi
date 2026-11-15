# Teacher Cui backend-controlled authorization messages

The authorization service owns a small allowlisted set of user-facing messages. It sends the messages with client policy, login, and heartbeat responses; the desktop client validates them again and falls back to built-in Chinese copy when the field is missing or invalid. Stable error codes remain authoritative and are still used for control flow.

Messages are limited to 300 characters and reject control characters and angle brackets. The admin endpoint and page do not log message bodies. Updating a message takes effect for connected clients on the next heartbeat; this protocol requires one client update, after which message changes do not require another installer.
