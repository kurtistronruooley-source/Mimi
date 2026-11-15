# Teacher Cui 1.2.7 — Windows native transport for caption speech

## Decision

The Windows Azure Speech path uses WinHTTP with Schannel and automatic proxy
selection. WinHTTP falls back to a direct connection when Windows has no proxy,
so the client does not require Clash or any other proxy configuration. The
non-Windows path keeps the existing reqwest transport.

Voice discovery and synthesis share the same bounded native request helper,
with a 20-second timeout and a 16 MiB response limit. Credentials and caption
text remain request-local and are never logged or returned through diagnostics.
The voice catalog keeps its previous 4 MiB limit.

## Reason

The previous Windows reqwest/Rustls speech path reported a generic network
failure even though the same Azure credential and endpoint worked from the
machine's native Windows HTTPS stack. Using Schannel aligns the client with
Windows certificate and proxy behavior without forcing a proxy on users.
