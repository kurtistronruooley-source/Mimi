//! Deterministic Traditional-to-Simplified Chinese subtitle normalization.
//!
//! Speech-to-speech models such as Gemini Live Translate do not expose a
//! source script setting and can occasionally emit Traditional Chinese under
//! noisy or reverberant Mandarin speech. This module normalizes Traditional
//! Chinese text to Simplified Chinese locally only when the session language
//! policy expects Simplified Chinese, while preserving explicit Traditional
//! Chinese sessions as well as Japanese and Korean scripts.

#[path = "simplified_chinese_table.rs"]
mod table;

use crate::core::models::{SourceLanguage, TargetLanguage, UtteranceRole};
use crate::core::protocols::live_translate::LiveTranslateServerEvent;
use std::borrow::Cow;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SourceSimplifiedPolicy {
    #[default]
    Never,
    /// Source language is explicitly Simplified Chinese (or Chinese-English mixed / Shanghainese).
    ExplicitChinese,
    /// Source language is automatic: normalize Chinese captions unless script or
    /// reported language indicates Japanese or Korean.
    AutoChinese,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SimplifiedChinesePolicy {
    pub source: SourceSimplifiedPolicy,
    pub normalize_translation: bool,
}

impl SimplifiedChinesePolicy {
    pub const DISABLED: Self = Self {
        source: SourceSimplifiedPolicy::Never,
        normalize_translation: false,
    };

    pub fn for_languages(source_language: SourceLanguage, target_language: TargetLanguage) -> Self {
        let normalize_translation = target_language == TargetLanguage::SimplifiedChinese;
        let source = if source_language == SourceLanguage::TraditionalChinese
            || target_language == TargetLanguage::TraditionalChinese
        {
            SourceSimplifiedPolicy::Never
        } else if matches!(
            source_language,
            SourceLanguage::Chinese
                | SourceLanguage::ChineseEnglishMixed
                | SourceLanguage::Shanghainese
        ) {
            SourceSimplifiedPolicy::ExplicitChinese
        } else if source_language == SourceLanguage::Automatic {
            SourceSimplifiedPolicy::AutoChinese
        } else {
            SourceSimplifiedPolicy::Never
        };
        Self {
            source,
            normalize_translation,
        }
    }

    pub const fn is_disabled(self) -> bool {
        matches!(self.source, SourceSimplifiedPolicy::Never) && !self.normalize_translation
    }

    pub const fn to_u8(self) -> u8 {
        let source_bits = match self.source {
            SourceSimplifiedPolicy::Never => 0,
            SourceSimplifiedPolicy::ExplicitChinese => 1,
            SourceSimplifiedPolicy::AutoChinese => 2,
        };
        (source_bits << 1) | (self.normalize_translation as u8)
    }

    pub const fn from_u8(raw: u8) -> Self {
        let normalize_translation = (raw & 1) != 0;
        let source = match raw >> 1 {
            1 => SourceSimplifiedPolicy::ExplicitChinese,
            2 => SourceSimplifiedPolicy::AutoChinese,
            _ => SourceSimplifiedPolicy::Never,
        };
        Self {
            source,
            normalize_translation,
        }
    }

    pub fn normalize_source(self, text: &mut String, reported_language: Option<&str>) {
        match self.source {
            SourceSimplifiedPolicy::Never => return,
            SourceSimplifiedPolicy::ExplicitChinese => {
                if contains_japanese_kana(text) || contains_hangul(text) {
                    return;
                }
            }
            SourceSimplifiedPolicy::AutoChinese => {
                if is_non_chinese_cjk_language(reported_language)
                    || contains_japanese_kana(text)
                    || contains_hangul(text)
                {
                    return;
                }
            }
        }
        normalize_to_simplified_in_place(text);
    }

    pub fn normalize_translation(self, text: &mut String) {
        if self.normalize_translation {
            normalize_to_simplified_in_place(text);
        }
    }

    pub fn normalize_event(self, event: &mut LiveTranslateServerEvent) {
        if self.is_disabled() {
            return;
        }
        match event {
            LiveTranslateServerEvent::SourceDraft { text, language }
            | LiveTranslateServerEvent::SourceUtteranceDraft { text, language, .. }
            | LiveTranslateServerEvent::SourceFinal { text, language }
            | LiveTranslateServerEvent::SourceUtteranceFinal { text, language, .. } => {
                self.normalize_source(text, language.as_deref());
            }
            LiveTranslateServerEvent::TranslationDraft(text)
            | LiveTranslateServerEvent::TranslationFinal(text) => {
                self.normalize_translation(text);
            }
            LiveTranslateServerEvent::UtteranceText {
                role,
                text,
                language,
                ..
            } => match role {
                UtteranceRole::Source => self.normalize_source(text, language.as_deref()),
                UtteranceRole::Translation => self.normalize_translation(text),
            },
            LiveTranslateServerEvent::SubtitlePreviewPair {
                source,
                language,
                translation,
                ..
            }
            | LiveTranslateServerEvent::SubtitleIdentifiedPreviewPair {
                source,
                language,
                translation,
                ..
            }
            | LiveTranslateServerEvent::SubtitleFinalPair {
                source,
                language,
                translation,
            }
            | LiveTranslateServerEvent::SubtitleIdentifiedFinalPair {
                source,
                language,
                translation,
                ..
            }
            | LiveTranslateServerEvent::SubtitleConfirmedPair {
                source,
                language,
                translation,
                ..
            } => {
                self.normalize_source(source, language.as_deref());
                self.normalize_translation(translation);
            }
            LiveTranslateServerEvent::SubtitleSourceBoundary { .. }
            | LiveTranslateServerEvent::SessionCreated
            | LiveTranslateServerEvent::SessionUpdated
            | LiveTranslateServerEvent::TranslationStarted
            | LiveTranslateServerEvent::PreviewTranslationStarted { .. }
            | LiveTranslateServerEvent::PreviewTranslationFinished { .. }
            | LiveTranslateServerEvent::SubtitlePreviewCleared
            | LiveTranslateServerEvent::SubtitlePreviewWithdrawn { .. }
            | LiveTranslateServerEvent::TranslationDeferred(_)
            | LiveTranslateServerEvent::UtteranceRegistered { .. }
            | LiveTranslateServerEvent::SessionFinished
            | LiveTranslateServerEvent::Error { .. }
            | LiveTranslateServerEvent::Ignored { .. } => {}
        }
    }
}

pub fn normalize_to_simplified_in_place(text: &mut String) {
    if let Cow::Owned(converted) = to_simplified_chinese(text) {
        *text = converted;
    }
}

/// Converts Traditional Chinese characters and context-sensitive phrases to
/// Simplified Chinese using greedy longest-match OpenCC T2S rules.
/// Returns `Cow::Borrowed` without allocating when no character changes.
pub fn to_simplified_chinese(text: &str) -> Cow<'_, str> {
    if text.is_ascii() {
        return Cow::Borrowed(text);
    }

    let mut out: Option<String> = None;
    let mut byte_idx = 0;

    while byte_idx < text.len() {
        let rest = &text[byte_idx..];
        let Some(ch) = rest.chars().next() else {
            break;
        };

        if let Some((matched_bytes, replacement)) = match_phrase(rest, ch) {
            if replacement != &rest[..matched_bytes] {
                let buf = out.get_or_insert_with(|| {
                    let mut s = String::with_capacity(text.len());
                    s.push_str(&text[..byte_idx]);
                    s
                });
                buf.push_str(replacement);
            } else if let Some(buf) = out.as_mut() {
                buf.push_str(replacement);
            }
            byte_idx += matched_bytes;
            continue;
        }

        let mapped = map_char(ch);
        if mapped != ch {
            let buf = out.get_or_insert_with(|| {
                let mut s = String::with_capacity(text.len());
                s.push_str(&text[..byte_idx]);
                s
            });
            buf.push(mapped);
        } else if let Some(buf) = out.as_mut() {
            buf.push(ch);
        }
        byte_idx += ch.len_utf8();
    }

    match out {
        Some(converted) => Cow::Owned(converted),
        None => Cow::Borrowed(text),
    }
}

fn match_phrase(rest: &str, first: char) -> Option<(usize, &'static str)> {
    if table::PHRASE_FIRST_CHARS.binary_search(&first).is_err() {
        return None;
    }

    let mut boundaries = [0usize; table::MAX_PHRASE_CHARS + 1];
    let mut char_count = 0;
    for (offset, ch) in rest.char_indices() {
        char_count += 1;
        boundaries[char_count] = offset + ch.len_utf8();
        if char_count == table::MAX_PHRASE_CHARS {
            break;
        }
    }

    for len in (2..=char_count).rev() {
        let end = boundaries[len];
        let candidate = &rest[..end];
        if let Ok(index) = table::TS_PHRASES.binary_search_by_key(&candidate, |&(src, _)| src) {
            return Some((end, table::TS_PHRASES[index].1));
        }
    }
    None
}

fn map_char(ch: char) -> char {
    match table::TS_CHARACTERS.binary_search_by_key(&ch, |&(src, _)| src) {
        Ok(index) => table::TS_CHARACTERS[index].1,
        Err(_) => ch,
    }
}

fn contains_japanese_kana(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch,
            '\u{3040}'..='\u{309F}'
                | '\u{30A0}'..='\u{30FF}'
                | '\u{31F0}'..='\u{31FF}'
                | '\u{FF65}'..='\u{FF9F}'
        )
    })
}

fn contains_hangul(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch,
            '\u{AC00}'..='\u{D7AF}' | '\u{1100}'..='\u{11FF}' | '\u{3130}'..='\u{318F}'
        )
    })
}

fn is_non_chinese_cjk_language(reported_language: Option<&str>) -> bool {
    let Some(raw) = reported_language else {
        return false;
    };
    let lower = raw.trim().to_ascii_lowercase();
    lower == "ja"
        || lower.starts_with("ja-")
        || lower.starts_with("ja_")
        || lower == "jpn"
        || lower == "ko"
        || lower.starts_with("ko-")
        || lower.starts_with("ko_")
        || lower == "kor"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_tables_are_strictly_sorted_for_binary_search() {
        assert!(table::PHRASE_FIRST_CHARS
            .windows(2)
            .all(|pair| pair[0] < pair[1]));
        assert!(table::TS_PHRASES
            .windows(2)
            .all(|pair| pair[0].0 < pair[1].0));
        assert!(table::TS_CHARACTERS
            .windows(2)
            .all(|pair| pair[0].0 < pair[1].0));
    }

    #[test]
    fn converts_traditional_chinese_and_disambiguates_phrases() {
        assert_eq!(
            to_simplified_chinese(
                "然後我們討論這個問題，瞭解一下實際運行情況，請大家反覆確認並回覆。"
            ),
            "然后我们讨论这个问题，了解一下实际运行情况，请大家反复确认并回复。"
        );
        assert_eq!(
            to_simplified_chinese("乾坤未定，今天頭髮洗得乾乾淨淨。"),
            "乾坤未定，今天头发洗得干干净净。"
        );
        assert_eq!(
            to_simplified_chinese("這裏和那裡都有臺灣的網路資訊囉。"),
            "这里和那里都有台湾的网路资讯啰。"
        );
    }

    #[test]
    fn skips_allocation_for_ascii_and_already_simplified_chinese() {
        assert!(matches!(
            to_simplified_chinese("Hello Gemini 4 Live Translate!"),
            Cow::Borrowed(_)
        ));
        assert!(matches!(
            to_simplified_chinese("今天我们讨论这个翻译结果的准确性。"),
            Cow::Borrowed(_)
        ));
    }

    #[test]
    fn policy_normalizes_auto_chinese_source_for_zh_to_en_while_protecting_ja_and_ko() {
        let policy = SimplifiedChinesePolicy::for_languages(
            SourceLanguage::Automatic,
            TargetLanguage::English,
        );
        assert!(!policy.normalize_translation);
        assert_eq!(policy.source, SourceSimplifiedPolicy::AutoChinese);

        let mut pair = LiveTranslateServerEvent::SubtitleFinalPair {
            source: "然後我們繼續討論這個翻譯品質問題。".into(),
            language: None,
            translation: "Then we continue discussing this translation quality issue.".into(),
        };
        policy.normalize_event(&mut pair);
        assert_eq!(
            pair,
            LiveTranslateServerEvent::SubtitleFinalPair {
                source: "然后我们继续讨论这个翻译品质问题。".into(),
                language: None,
                translation: "Then we continue discussing this translation quality issue.".into(),
            }
        );

        let mut japanese_kana = LiveTranslateServerEvent::SourceDraft {
            text: "經濟成長について話し合いましょう。".into(),
            language: None,
        };
        policy.normalize_event(&mut japanese_kana);
        assert_eq!(
            japanese_kana,
            LiveTranslateServerEvent::SourceDraft {
                text: "經濟成長について話し合いましょう。".into(),
                language: None,
            }
        );

        let mut japanese_reported = LiveTranslateServerEvent::SourceFinal {
            text: "會議議程".into(),
            language: Some("ja-JP".into()),
        };
        policy.normalize_event(&mut japanese_reported);
        assert_eq!(
            japanese_reported,
            LiveTranslateServerEvent::SourceFinal {
                text: "會議議程".into(),
                language: Some("ja-JP".into()),
            }
        );

        let mut korean = LiveTranslateServerEvent::SourceDraft {
            text: "한국어 會議".into(),
            language: None,
        };
        policy.normalize_event(&mut korean);
        assert_eq!(
            korean,
            LiveTranslateServerEvent::SourceDraft {
                text: "한국어 會議".into(),
                language: None,
            }
        );

        let mut korean_reported = LiveTranslateServerEvent::SourceFinal {
            text: "會議議程".into(),
            language: Some("ko-KR".into()),
        };
        policy.normalize_event(&mut korean_reported);
        assert_eq!(
            korean_reported,
            LiveTranslateServerEvent::SourceFinal {
                text: "會議議程".into(),
                language: Some("ko-KR".into()),
            }
        );
    }

    #[test]
    fn policy_preserves_explicit_traditional_chinese_and_normalizes_simplified_targets() {
        let trad_target = SimplifiedChinesePolicy::for_languages(
            SourceLanguage::Automatic,
            TargetLanguage::TraditionalChinese,
        );
        assert!(trad_target.is_disabled());

        let trad_source = SimplifiedChinesePolicy::for_languages(
            SourceLanguage::TraditionalChinese,
            TargetLanguage::English,
        );
        assert!(trad_source.is_disabled());

        let trad_to_simp = SimplifiedChinesePolicy::for_languages(
            SourceLanguage::TraditionalChinese,
            TargetLanguage::SimplifiedChinese,
        );
        let mut pair = LiveTranslateServerEvent::SubtitleFinalPair {
            source: "這個軟體很好用。".into(),
            language: Some("zh-Hant".into()),
            translation: "這個軟體很好用。".into(),
        };
        trad_to_simp.normalize_event(&mut pair);
        assert_eq!(
            pair,
            LiveTranslateServerEvent::SubtitleFinalPair {
                source: "這個軟體很好用。".into(),
                language: Some("zh-Hant".into()),
                translation: "这个软体很好用。".into(),
            }
        );

        let ja_to_simp = SimplifiedChinesePolicy::for_languages(
            SourceLanguage::Japanese,
            TargetLanguage::SimplifiedChinese,
        );
        let mut ja_pair = LiveTranslateServerEvent::SubtitleFinalPair {
            source: "會議".into(),
            language: Some("ja".into()),
            translation: "這個會議很重要，關於ソニー的產品。".into(),
        };
        ja_to_simp.normalize_event(&mut ja_pair);
        assert_eq!(
            ja_pair,
            LiveTranslateServerEvent::SubtitleFinalPair {
                source: "會議".into(),
                language: Some("ja".into()),
                translation: "这个会议很重要，关于ソニー的产品。".into(),
            }
        );
    }

    #[test]
    fn compact_u8_encoding_round_trips_every_policy_state() {
        for source in [
            SourceSimplifiedPolicy::Never,
            SourceSimplifiedPolicy::ExplicitChinese,
            SourceSimplifiedPolicy::AutoChinese,
        ] {
            for normalize_translation in [false, true] {
                let policy = SimplifiedChinesePolicy {
                    source,
                    normalize_translation,
                };
                assert_eq!(SimplifiedChinesePolicy::from_u8(policy.to_u8()), policy);
            }
        }
    }
}
