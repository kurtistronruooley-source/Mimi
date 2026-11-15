# Teacher Cui 1.3.0 classroom assistant

Accepted 2026-11-11. Opt-in classroom text capture, independent of translation
sessions/history. Confirmed source-labelled captions only; no audio. Local
account-isolated DPAPI storage until explicit deletion. Separate right-side
window, neutral styling with six semantic section accents, Chinese/English/
bilingual. Background alpha follows the subtitle wall, not whole-window opacity.
Keep the existing overlay's native hit testing, speech-only region and drag bar.

Explicit classroom Start/End and per-class consent. Microphone defaults to tutor,
system to student but roles are user assignments, not speaker identification.
Collect through clear/pause/reconnect; never retroactively copy overlay history.
Manual analysis snapshots confirmed content; optional per-class native timer at
deadline minus five minutes, one-shot, no focus stealing or expired auto upload.
End does not auto-call the model. Restart never resumes collection or schedules.

Model is exactly qwen3.8-max-0902 on Beijing Chat Completions with the currently
assigned Key and workspace. No backend changes, fallback model, update publish
or installation. Separate bounded task; transient failures retry at most three
times, with visible progress/cancel. Credentials and request bodies stay native.
References must resolve to this snapshot. Student plan is separate from tutor
assessment. Transcript cannot establish actual pronunciation/accent, mental
state or a complete proficiency level: tentative teaching observations must
state limitations and require tutor verification, never clinical inference.

Bound caption files/count at existing 2 MiB / 10,000 entries. Persist encrypted
per-caption revisions and metadata atomically; no full-class permanent RAM copy.
Each provider upload is bounded at 200,000 characters, but there is no fixed
classroom chunk-count ceiling. Larger snapshots are merged in bounded groups
until one report remains; the confirmation dialog shows the resulting request
count before upload. A single caption that exceeds the per-request bound is
rejected rather than silently truncated. Report generation is independent of
the existing translation timer/quota. Recording failure pauses only classroom
collection and marks incomplete coverage.

Backup before edits: E:/TeacherCuiBackups/1.3.0-before-classroom-20261111-190208
(1,673 verified source entries and old 1.2.10 installer/checksum/notes).
Verify preview before complete checks; native and real-model acceptance are
separate from synthetic fixtures. Deliver unsigned x64 NSIS, SHA-256 and matched
English/Chinese notes, retaining old source/installers and all user data.

## Tutor read-aloud refinement

All six sections are directly readable, warm second-person teacher-to-student
feedback, not third-person diagnostic notes. Ground care in actual classroom
details and useful explanations, never invented feelings or inflated praise.
For a rich transcript the first four modules target about 120–240 Chinese
characters / 90–160 English words each, as a flexible editorial guide, never
a minimum that forces padding. Sparse evidence warrants honest shorter content.
Essentials form a connected overview; progress shows evidenced changes;
learning focus pairs original/correction/practice; next lesson gives 1–3 shared
activities with success criteria; exercises include usable questions, answers
and homework; ending gives four spoken stages totalling five minutes. Paragraph
blocks replace identical terse lists. The student plan stays a separate take-away.

Compact side panel; Chinese-only section headings, no visible evidence buttons
or Observed/Suggestion labels. Internal reference validation is unchanged.
Simple setup exposes optional title, optional end time and one automatic-summary
checkbox; role assignments live under Advanced and remain editable this class.

## Repeated report-format failure repair

The original prompt's pseudo-JSON student-plan placeholder is replaced with a
complete generated six-section JSON example that itself passes the report
contract test. Thinking remains disabled. Compatible response wrappers, extra
metadata, the `student_plan` spelling and a permutation of exactly six unique
known sections are accepted locally without another paid request. Required
bilingual paragraphs, limits and exact snapshot evidence are still validated;
missing teaching content and invented citations are never filled in silently.
Failures expose fixed schema-position labels in the existing job error and
content-free tracing rather than flattening every failure into one generic
message. No response body, unknown key names, lesson text or credentials enter
diagnostics. Prior successful reports remain untouched; format failures do not
automatically issue another paid request.

Use official strict `response_format: {type: "json_schema", json_schema:
{name, strict: true, schema}}`, not JSON-object-only mode. The schema fixes all
six ordered module IDs, required bilingual paragraphs, citation-list types,
kind enums, student-plan shape and bounded list/string sizes. Local semantic
and exact-citation validation remains required. Verified against the official
[structured-output documentation](https://help.aliyun.com/zh/model-studio/qwen-structured-output)
on 2026-11-11: Qwen3.8-Max supports JSON Schema; JSON Object does not guarantee
field/type stability. Follow the documented guidance to omit `max_tokens` for
structured output; keep the existing 256 KiB response cap, bounded chunk/request
plan and a 180-second analysis-only HTTP deadline. No model fallback or global
network-policy change. This deadline was increased after an independent real
120-second timeout, not treated as evidence for the structural failure.

## Snapshot citations, streaming and durable diagnostics

Each request's strict schema binds evidence strings to a sorted enum of that
request's exact snapshot IDs (chunk-local for summaries, whole-snapshot for the
merge). Empty allowlists permit only empty citation arrays. Keep native exact
validation; never remove an invalid citation or downgrade a claim to make it pass.

Use official Chat Completions SSE with usage. Bound decoded JSON to 256 KiB,
each line/event to 256 KiB, wire traffic to 16 MiB, event count to 65,536 and JSON
nesting to 64. Scan content once and publish only complete, validated modules.
Only the final whole-class request may populate the preview. Partial previews
are transient, clearly labelled, cannot be copied/exported as a saved report,
and are cleared on retry, cancellation, failure, logout and a new task. Require
normal finish plus SSE completion before saving the full validated report.
No automatic paid repair request for an evidence/schema failure.

Persist content-free diagnostics in the app-private diagnostics directory:
classroom.jsonl and classroom.previous.jsonl, rotating at 512 KiB each. Record
local task UUID, time/version, step/retry, safe provider request UUID, HTTP status,
first-content/module/total timings, token/count/byte metadata and fixed failure
labels/stages. Never record caption IDs/text, report/response bodies, credentials,
account names or endpoint URLs. Reuse private ACL/permissions; a log write failure
is visible but does not stop translation/analysis. Display the task UUID beside
analysis errors. Normal Windows GUI tracing alone is not persistent evidence.
Past failures without saved diagnostics remain untraceable at raw-response level.
