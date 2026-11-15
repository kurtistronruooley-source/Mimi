//! Bounded SSE decoding and single-pass JSON section framing.
use super::*;
use std::time::Instant;

const CONTENT_LIMIT: usize = 256 * 1024;
const FRAME_LIMIT: usize = 256 * 1024;
const WIRE_LIMIT: usize = 16 * 1024 * 1024;
fn failure(code: &'static str) -> AnalysisFailure {
    AnalysisFailure {
        code,
        retry_after: None,
    }
}

#[derive(Default)]
pub(super) struct Decoder {
    line: Vec<u8>,
    data: Vec<u8>,
    wire: usize,
    frames: usize,
    done: bool,
    finish: Option<String>,
    usage: serde_json::Value,
    content: Sections,
}
impl Decoder {
    pub fn feed(
        &mut self,
        bytes: &[u8],
        refs: &HashSet<String>,
        diagnostic: &mut AnalysisDiagnostic,
        observer: &mut impl FnMut(AnalysisEvent),
        started: Instant,
    ) -> Result<(), AnalysisFailure> {
        self.wire = self.wire.saturating_add(bytes.len());
        if self.wire > WIRE_LIMIT {
            return Err(failure("lesson_stream_limit"));
        }
        for &b in bytes {
            if b != b'\n' {
                if self.line.len() >= FRAME_LIMIT {
                    return Err(failure("lesson_stream_limit"));
                }
                self.line.push(b);
                continue;
            }
            if self.line.last() == Some(&b'\r') {
                self.line.pop();
            }
            let line = std::mem::take(&mut self.line);
            if line.is_empty() {
                if !self.data.is_empty() {
                    self.event(refs, diagnostic, observer, started)?;
                    self.data.clear();
                }
            } else if let Some(data) = line.strip_prefix(b"data:") {
                let data = data.strip_prefix(b" ").unwrap_or(data);
                if self.data.len() + data.len() + 1 > FRAME_LIMIT {
                    return Err(failure("lesson_stream_limit"));
                }
                if !self.data.is_empty() {
                    self.data.push(b'\n');
                }
                self.data.extend_from_slice(data);
            }
        }
        Ok(())
    }
    fn event(
        &mut self,
        refs: &HashSet<String>,
        diagnostic: &mut AnalysisDiagnostic,
        observer: &mut impl FnMut(AnalysisEvent),
        started: Instant,
    ) -> Result<(), AnalysisFailure> {
        if self.done {
            return Err(failure("lesson_stream_protocol"));
        }
        self.frames += 1;
        if self.frames > 65536 {
            return Err(failure("lesson_stream_limit"));
        }
        if self.data == b"[DONE]" {
            self.done = true;
            return Ok(());
        }
        let value: serde_json::Value =
            serde_json::from_slice(&self.data).map_err(|_| failure("lesson_stream_protocol"))?;
        if let Some(error) = value.get("error") {
            let status = error
                .get("status")
                .and_then(|v| v.as_u64())
                .and_then(|v| u16::try_from(v).ok())
                .unwrap_or(400);
            return Err(super::status_failure(status, None));
        }
        if let Some(usage) = value.get("usage").filter(|v| v.is_object()) {
            self.usage = usage.clone();
            diagnostic.input_tokens = usage
                .get("prompt_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            diagnostic.output_tokens = usage
                .get("completion_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
        }
        if let Some(text) = value
            .pointer("/choices/0/delta/content")
            .and_then(|v| v.as_str())
            .filter(|v| !v.is_empty())
        {
            if self.finish.is_some() {
                return Err(failure("lesson_stream_protocol"));
            }
            if self.content.bytes.is_empty() {
                diagnostic.stage = AnalysisStage::FirstContent;
                diagnostic.elapsed_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
                observer(AnalysisEvent::Diagnostic(diagnostic.clone()));
            }
            diagnostic.response_bytes = self.content.bytes.len().saturating_add(text.len());
            diagnostic.stage = AnalysisStage::Validation;
            self.content
                .append(text, refs, &mut |section| {
                    diagnostic.section_count += 1;
                    diagnostic.stage = AnalysisStage::SectionValidated;
                    diagnostic.elapsed_ms =
                        started.elapsed().as_millis().min(u64::MAX as u128) as u64;
                    observer(AnalysisEvent::Diagnostic(diagnostic.clone()));
                    observer(AnalysisEvent::Section(section));
                })
                .inspect_err(|_| {
                    diagnostic.invalid_reference_count = self.content.invalid_refs;
                })?;
            diagnostic.response_bytes = self.content.bytes.len();
        }
        if let Some(reason) = value
            .pointer("/choices/0/finish_reason")
            .and_then(|v| v.as_str())
        {
            self.finish = Some(
                match reason {
                    "stop" => "stop",
                    "length" => "length",
                    _ => "other",
                }
                .into(),
            );
        }
        Ok(())
    }
    pub fn finish(self) -> Result<serde_json::Value, AnalysisFailure> {
        if self.finish.as_deref() == Some("length") {
            return Err(failure("lesson_output_truncated"));
        }
        if !self.done
            || !self.line.is_empty()
            || !self.data.is_empty()
            || self.finish.as_deref() != Some("stop")
        {
            return Err(failure("lesson_stream_incomplete"));
        }
        let content =
            String::from_utf8(self.content.bytes).map_err(|_| failure("lesson_invalid_json"))?;
        Ok(
            serde_json::json!({"choices":[{"finish_reason":"stop","message":{"content":content}}],"usage":self.usage}),
        )
    }
}

#[derive(Default)]
struct Sections {
    bytes: Vec<u8>,
    cursor: usize,
    depth: usize,
    quoted: bool,
    escaped: bool,
    string_start: usize,
    root_key: String,
    in_sections: bool,
    section_start: Option<usize>,
    seen: HashSet<String>,
    invalid_refs: usize,
}
impl Sections {
    fn append(
        &mut self,
        text: &str,
        refs: &HashSet<String>,
        emit: &mut impl FnMut(Section),
    ) -> Result<(), AnalysisFailure> {
        if self.bytes.len().saturating_add(text.len()) > CONTENT_LIMIT {
            return Err(failure("lesson_stream_limit"));
        }
        self.bytes.extend_from_slice(text.as_bytes());
        while self.cursor < self.bytes.len() {
            let i = self.cursor;
            let b = self.bytes[i];
            self.cursor += 1;
            if self.quoted {
                if self.escaped {
                    self.escaped = false;
                } else if b == b'\\' {
                    self.escaped = true;
                } else if b == b'"' {
                    self.quoted = false;
                    if self.depth == 1 {
                        self.root_key =
                            serde_json::from_slice::<String>(&self.bytes[self.string_start..=i])
                                .map_err(|_| failure("lesson_invalid_json"))?;
                    }
                }
                continue;
            }
            match b {
                b'"' => {
                    self.quoted = true;
                    self.string_start = i;
                }
                b'{' | b'[' => {
                    if self.depth == 1 && b == b'[' && self.root_key == "sections" {
                        self.in_sections = true;
                    } else if self.in_sections && self.depth == 2 && b == b'{' {
                        self.section_start = Some(i);
                    }
                    self.depth += 1;
                    if self.depth > 64 {
                        return Err(failure("lesson_stream_limit"));
                    }
                }
                b'}' | b']' => {
                    if self.in_sections && self.depth == 3 && b == b'}' {
                        let start = self
                            .section_start
                            .take()
                            .ok_or_else(|| failure("lesson_invalid_sections"))?;
                        let section: Section = serde_json::from_slice(&self.bytes[start..=i])
                            .map_err(|_| failure("lesson_invalid_schema"))?;
                        if !SECTION_IDS.contains(&section.id.as_str())
                            || !self.seen.insert(section.id.clone())
                        {
                            return Err(failure("lesson_invalid_sections"));
                        }
                        self.invalid_refs = section
                            .items
                            .iter()
                            .flat_map(|i| &i.evidence)
                            .filter(|id| !refs.contains(*id))
                            .count();
                        validate_items(&section.items, refs).map_err(failure)?;
                        emit(section);
                    }
                    if self.in_sections && self.depth == 2 && b == b']' {
                        self.in_sections = false;
                    }
                    self.depth = self
                        .depth
                        .checked_sub(1)
                        .ok_or_else(|| failure("lesson_invalid_json"))?;
                }
                _ => {}
            }
        }
        Ok(())
    }
}

pub(super) fn invalid_reference_count(text: &str, refs: &HashSet<String>) -> usize {
    // Parse only known evidence positions. No raw values ever enter diagnostics.
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return 0;
    };
    value
        .get("sections")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
        .flat_map(|s| {
            s.get("items")
                .and_then(|v| v.as_array())
                .into_iter()
                .flatten()
        })
        .chain(
            value
                .get("studentPlan")
                .or_else(|| value.get("student_plan"))
                .and_then(|v| v.as_array())
                .into_iter()
                .flatten(),
        )
        .flat_map(|i| {
            i.get("evidence")
                .and_then(|v| v.as_array())
                .into_iter()
                .flatten()
        })
        .filter_map(|v| v.as_str())
        .filter(|id| !refs.contains(*id))
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn wire(text: &str) -> Vec<u8> {
        let mut data = String::from(": ping\r\n\r\n");
        for part in text.chars() {
            let value = serde_json::json!({"choices":[{"delta":{"content":part.to_string()}}]});
            data.push_str(&format!("data: {value}\r\n\r\n"));
        }
        data.push_str("data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":34}}\n\ndata: [DONE]\n\n");
        data.into_bytes()
    }
    #[test]
    fn byte_split_utf8_sse_emits_only_complete_validated_sections_then_full_report() {
        let report = super::super::tests::sample_report();
        let text = serde_json::to_string(&report).unwrap();
        let data = wire(&text);
        let mut decoder = Decoder::default();
        let mut d = AnalysisDiagnostic::default();
        let mut sections = Vec::new();
        for b in data {
            decoder
                .feed(
                    &[b],
                    &HashSet::new(),
                    &mut d,
                    &mut |e| {
                        if let AnalysisEvent::Section(s) = e {
                            sections.push(s.id)
                        }
                    },
                    Instant::now(),
                )
                .unwrap();
        }
        assert_eq!(sections, SECTION_IDS);
        let full = decoder.finish().unwrap();
        assert!(parse_report_content(&full, &HashSet::new()).is_ok());
        assert_eq!(d.output_tokens, 34);
    }
    #[test]
    fn invalid_citation_never_emits_section_and_truncation_never_succeeds() {
        let mut report = super::super::tests::sample_report();
        report.sections[0].items[0].evidence = vec!["not-in-snapshot".into()];
        let mut decoder = Decoder::default();
        let mut emitted = 0;
        let mut diagnostic = AnalysisDiagnostic::default();
        let error = decoder
            .feed(
                &wire(&serde_json::to_string(&report).unwrap()),
                &HashSet::new(),
                &mut diagnostic,
                &mut |e| {
                    if matches!(e, AnalysisEvent::Section(_)) {
                        emitted += 1
                    }
                },
                Instant::now(),
            )
            .err()
            .unwrap();
        assert_eq!(error.code, "lesson_invalid_evidence");
        assert_eq!(emitted, 0);
        assert_eq!(diagnostic.invalid_reference_count, 1);
        assert_eq!(
            Decoder::default().finish().err().unwrap().code,
            "lesson_stream_incomplete"
        );
    }
    #[test]
    fn incomplete_after_preview_is_not_success_and_duplicate_module_is_rejected() {
        let report = super::super::tests::sample_report();
        let text = format!(
            "{{\"sections\":[{},",
            serde_json::to_string(&report.sections[0]).unwrap()
        );
        let content = serde_json::json!({"choices":[{"delta":{"content":text}}]});
        let mut decoder = Decoder::default();
        let mut count = 0;
        decoder
            .feed(
                format!("data: {content}\n\n").as_bytes(),
                &HashSet::new(),
                &mut AnalysisDiagnostic::default(),
                &mut |e| {
                    if matches!(e, AnalysisEvent::Section(_)) {
                        count += 1
                    }
                },
                Instant::now(),
            )
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(
            decoder.finish().err().unwrap().code,
            "lesson_stream_incomplete"
        );
        let mut report = report;
        report.sections[1].id = report.sections[0].id.clone();
        assert_eq!(
            Decoder::default()
                .feed(
                    &wire(&serde_json::to_string(&report).unwrap()),
                    &HashSet::new(),
                    &mut AnalysisDiagnostic::default(),
                    &mut |_| {},
                    Instant::now()
                )
                .err()
                .unwrap()
                .code,
            "lesson_invalid_sections"
        );
    }
    #[test]
    fn same_event_content_and_finish_is_valid_but_no_done_and_oversized_frames_are_not() {
        let value = serde_json::json!({"choices":[{"delta":{"content":serde_json::to_string(&super::super::tests::sample_report()).unwrap()},"finish_reason":"stop"}]});
        let mut decoder = Decoder::default();
        decoder
            .feed(
                format!("data: {value}\n\ndata: [DONE]\n\n").as_bytes(),
                &HashSet::new(),
                &mut AnalysisDiagnostic::default(),
                &mut |_| {},
                Instant::now(),
            )
            .unwrap();
        assert!(decoder.finish().is_ok());
        let error = Decoder::default()
            .feed(
                &vec![b'x'; FRAME_LIMIT + 1],
                &HashSet::new(),
                &mut AnalysisDiagnostic::default(),
                &mut |_| {},
                Instant::now(),
            )
            .err()
            .unwrap();
        assert_eq!(error.code, "lesson_stream_limit");
    }
    #[test]
    fn scanner_handles_escaped_delimiters_and_has_bounded_depth_and_content() {
        let mut report = super::super::tests::sample_report();
        report.sections[0].items[0].text.zh = "包含 } ] \\\" 转义".into();
        let mut scanner = Sections::default();
        let mut count = 0;
        let text = serde_json::to_string(&report).unwrap();
        for s in text.chars() {
            scanner
                .append(&s.to_string(), &HashSet::new(), &mut |_| count += 1)
                .unwrap();
        }
        assert_eq!(count, 6);
        assert_eq!(scanner.cursor, text.len());
        assert!(Sections::default()
            .append(&"[".repeat(65), &HashSet::new(), &mut |_| {})
            .is_err());
        assert!(Sections::default()
            .append(&" ".repeat(CONTENT_LIMIT + 1), &HashSet::new(), &mut |_| {})
            .is_err());
    }
}
