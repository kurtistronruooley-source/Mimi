# Real-service diagnostic Demo

The isolated Windows Demo is compiled with the `real-demo` Cargo feature and
the Tauri identifier `local.teachercui.translate.dev`. In that build only, the
Teacher Cui authority login gate is bypassed so a short real audio/provider
check can be performed without creating an account or consuming a production
account slot.

The Demo still uses its own app-data directory and the normal private local
credential store. It never reads, copies, extracts, or reveals credentials from
the production identifier or the authorization Key pool. A tester must add a
dedicated service profile and credential in the Demo settings before starting
real capture. The Demo must not be used as a release build or distributed as a
licensed client.

UI-test mode remains synthetic and is not evidence of real audio or provider
acceptance. Real acceptance requires a short, non-sensitive sample and records
capture, provider, and subtitle outcomes separately.
