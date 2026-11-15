//! Capture-driven idle policy. Unknown capture, recovery and sleep never count.
use std::time::Duration;

#[derive(Default)]
pub struct SilenceStop {
    choice: u16,
    silent: Duration,
}

impl SilenceStop {
    pub fn reset(&mut self) {
        self.silent = Duration::ZERO;
    }

    pub fn observe(
        &mut self,
        minutes: u16,
        elapsed: Duration,
        running: bool,
        all_observed: bool,
        any_sound: bool,
    ) -> bool {
        if self.choice != minutes {
            self.choice = minutes;
            self.reset();
        }
        if !matches!(minutes, 30 | 60 | 90 | 120) || !running {
            self.reset();
            return false;
        }
        if any_sound {
            self.reset();
            return false;
        }
        if !all_observed || elapsed > Duration::from_secs(5) {
            return false;
        }
        self.silent = self.silent.saturating_add(elapsed);
        self.silent >= Duration::from_secs(u64::from(minutes) * 60)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selected_sources_must_all_be_silent_and_observed() {
        let mut p = SilenceStop::default();
        for _ in 0..1799 {
            assert!(!p.observe(30, Duration::from_secs(1), true, true, false));
        }
        assert!(!p.observe(30, Duration::from_secs(1), true, true, true));
        for _ in 0..1800 {
            assert!(!p.observe(30, Duration::from_secs(1), true, false, false));
        }
        for _ in 0..1799 {
            assert!(!p.observe(30, Duration::from_secs(1), true, true, false));
        }
        assert!(p.observe(30, Duration::from_secs(1), true, true, false));
    }
    #[test]
    fn pause_choice_and_resume_reset_but_unknown_and_sleep_do_not_advance() {
        let mut p = SilenceStop::default();
        p.observe(30, Duration::from_secs(1), true, true, false);
        assert!(!p.observe(30, Duration::from_secs(3600), true, true, false));
        assert_eq!(p.silent, Duration::from_secs(1));
        p.observe(30, Duration::from_secs(1), false, true, false);
        assert_eq!(p.silent, Duration::ZERO);
        p.observe(60, Duration::from_secs(1), true, true, false);
        assert_eq!(p.silent, Duration::from_secs(1));
        assert!(!p.observe(0, Duration::from_secs(1), true, true, false));
    }
}
