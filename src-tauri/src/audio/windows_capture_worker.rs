//! Owns blocking Windows capture work outside Tokio. The slot remains reserved
//! until native resources have actually dropped, even if start/stop is cancelled.
//! Included on other desktop platforms only for lifecycle tests.

use super::SystemAudioCaptureError;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const POLL_INTERVAL: Duration = Duration::from_millis(5);
const SILENCE_TAIL_TRIGGER: Duration = Duration::from_millis(400);
const SILENCE_TAIL_INTERVAL: Duration = Duration::from_millis(100);
const SILENCE_TAIL_FRAMES: usize = 12;
const SILENCE_TAIL_AUDIBLE_PEAK: i16 = 64;

/// Emits bounded trailing silence frames after Windows WASAPI loopback stops
/// invoking callbacks so server-side VAD can cleanly close utterances.
#[derive(Default)]
pub(crate) struct SilenceTailPadder {
    last_pcm_at: Option<Instant>,
    last_tail_at: Option<Instant>,
    needs_tail: bool,
    tail_frames_sent: usize,
}

impl SilenceTailPadder {
    pub(crate) fn observe_pcm(&mut self, pcm: &[u8], now: Instant) {
        if pcm.is_empty() {
            return;
        }
        self.last_pcm_at = Some(now);
        self.last_tail_at = None;
        self.tail_frames_sent = 0;
        let audible = pcm.as_chunks::<2>().0.iter().any(|&sample| {
            i16::from_le_bytes(sample).saturating_abs() >= SILENCE_TAIL_AUDIBLE_PEAK
        });
        if audible {
            self.needs_tail = true;
        }
    }

    pub(crate) fn poll_silence_frame(
        &mut self,
        sample_rate_hz: u32,
        now: Instant,
    ) -> Option<Vec<u8>> {
        if !self.needs_tail {
            return None;
        }
        let last_pcm = self.last_pcm_at?;
        if now.saturating_duration_since(last_pcm) < SILENCE_TAIL_TRIGGER {
            return None;
        }
        if self.tail_frames_sent >= SILENCE_TAIL_FRAMES {
            self.needs_tail = false;
            return None;
        }
        if self
            .last_tail_at
            .is_some_and(|at| now.saturating_duration_since(at) < SILENCE_TAIL_INTERVAL)
        {
            return None;
        }
        self.last_tail_at = Some(now);
        self.tail_frames_sent += 1;
        if self.tail_frames_sent >= SILENCE_TAIL_FRAMES {
            self.needs_tail = false;
        }
        let frame_bytes = (sample_rate_hz as usize / 10) * 2;
        Some(vec![0u8; frame_bytes])
    }

    pub(crate) fn cancel(&mut self) {
        self.needs_tail = false;
        self.last_tail_at = None;
        self.tail_frames_sent = 0;
    }
}

/// Bound the caller's wait, not native ownership. A timed-out stop leaves the
/// worker reserved, so the next start cannot overlap its unfinished destruction.
pub(crate) async fn wait_for_previous_capture_release(
    stop: impl std::future::Future<Output = ()>,
    timeout: Duration,
) -> Result<(), SystemAudioCaptureError> {
    tokio::time::timeout(timeout, stop)
        .await
        .map_err(|_| SystemAudioCaptureError::PreviousCaptureStopping)
}

/// Per-worker metadata only. Native streams belong to the `start` closure, so
/// its completion flag cannot precede their destruction.
pub(crate) struct Worker<T> {
    pub(crate) data: T,
    cancelled: AtomicBool,
    finished: AtomicBool,
}

impl<T> Worker<T> {
    pub(crate) fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub(crate) fn finished(&self) -> bool {
        self.finished.load(Ordering::SeqCst)
    }

    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }
}

pub(crate) struct WorkerSlot<T> {
    current: Mutex<Option<Arc<Worker<T>>>>,
}

impl<T> Default for WorkerSlot<T> {
    fn default() -> Self {
        Self {
            current: Mutex::new(None),
        }
    }
}

impl<T> Drop for WorkerSlot<T> {
    fn drop(&mut self) {
        if let Some(worker) = self.current.get_mut().unwrap().as_ref() {
            worker.cancel();
        }
    }
}

struct CancelStartOnDrop<T>(Option<Arc<Worker<T>>>);

impl<T> Drop for CancelStartOnDrop<T> {
    fn drop(&mut self) {
        if let Some(worker) = &self.0 {
            worker.cancel();
        }
    }
}

struct FinishWorkerOnDrop<T>(Arc<Worker<T>>);

impl<T> Drop for FinishWorkerOnDrop<T> {
    fn drop(&mut self) {
        self.0.finished.store(true, Ordering::SeqCst);
    }
}

impl<T: Default + Send + Sync + 'static> WorkerSlot<T> {
    pub(crate) fn current(&self) -> Option<Arc<Worker<T>>> {
        self.current.lock().unwrap().clone()
    }

    fn reserve(&self) -> Result<Arc<Worker<T>>, SystemAudioCaptureError> {
        let mut slot = self.current.lock().unwrap();
        if let Some(worker) = slot.as_ref() {
            if !worker.finished() {
                return Err(if worker.cancelled() {
                    SystemAudioCaptureError::PreviousCaptureStopping
                } else {
                    SystemAudioCaptureError::AlreadyRunning
                });
            }
        }
        let worker = Arc::new(Worker {
            data: T::default(),
            cancelled: AtomicBool::new(false),
            finished: AtomicBool::new(false),
        });
        *slot = Some(Arc::clone(&worker));
        Ok(worker)
    }

    /// The closure owns resolve/build/play/rebind/drop and must check cancellation
    /// before starting native work and after any blocking native operation. It
    /// sends readiness once, then keeps its native resources on this thread.
    /// Never capture the slot itself: its final Drop must remain able to cancel.
    pub(crate) async fn start(
        &self,
        run: impl FnOnce(Arc<Worker<T>>, oneshot::Sender<Result<(), SystemAudioCaptureError>>)
            + Send
            + 'static,
    ) -> Result<(), SystemAudioCaptureError> {
        let worker = self.reserve()?;
        let mut cancel_start = CancelStartOnDrop(Some(Arc::clone(&worker)));
        let (ready_tx, ready_rx) = oneshot::channel();
        let thread_worker = Arc::clone(&worker);
        if std::thread::Builder::new()
            .name("mimi-windows-audio".into())
            .spawn(move || {
                // `run` owns all native locals and captured resources. Its
                // return/unwind drops them before this completion is published.
                let _finished = FinishWorkerOnDrop(Arc::clone(&thread_worker));
                run(thread_worker, ready_tx);
            })
            .is_err()
        {
            worker.finished.store(true, Ordering::SeqCst);
            return Err(SystemAudioCaptureError::NativeStartFailed);
        }
        ready_rx
            .await
            .map_err(|_| SystemAudioCaptureError::NativeStartFailed)??;
        if worker.cancelled() {
            return Err(SystemAudioCaptureError::StartCancelled);
        }
        cancel_start.0 = None;
        Ok(())
    }

    /// Cancellation is immediate; native destruction is cooperative and may
    /// remain blocked. Dropping this wait never detaches ownership from the slot.
    pub(crate) async fn stop(&self) {
        if let Some(worker) = self.current() {
            worker.cancel();
            while !worker.finished() {
                tokio::time::sleep(POLL_INTERVAL).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Condvar;

    #[derive(Default)]
    struct Gate {
        released: Mutex<bool>,
        changed: Condvar,
    }

    impl Gate {
        fn wait(&self) {
            let mut released = self.released.lock().unwrap();
            while !*released {
                released = self.changed.wait(released).unwrap();
            }
        }

        fn release(&self) {
            *self.released.lock().unwrap() = true;
            self.changed.notify_all();
        }
    }

    struct ReleaseOnDrop(Arc<Gate>);

    impl Drop for ReleaseOnDrop {
        fn drop(&mut self) {
            self.0.release();
        }
    }

    struct BlockingDrop {
        entered: Option<oneshot::Sender<()>>,
        release: Arc<Gate>,
    }

    impl Drop for BlockingDrop {
        fn drop(&mut self) {
            if let Some(entered) = self.entered.take() {
                let _ = entered.send(());
            }
            self.release.wait();
        }
    }

    fn run_until_cancelled<T>(worker: Arc<Worker<T>>) {
        while !worker.cancelled() {
            std::thread::sleep(POLL_INTERVAL);
        }
    }

    async fn await_stopped<T: Default + Send + Sync + 'static>(slot: &WorkerSlot<T>) {
        tokio::time::timeout(Duration::from_secs(2), slot.stop())
            .await
            .expect("released native resources must finish");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn blocked_native_drop_allows_stop_timeout_but_prevents_a_new_start() {
        let slot = WorkerSlot::<()>::default();
        let release = Arc::new(Gate::default());
        let _release_on_failure = ReleaseOnDrop(Arc::clone(&release));
        let native_release = Arc::clone(&release);
        let (entered_tx, entered_rx) = oneshot::channel();
        slot.start(move |worker, ready| {
            let _native = BlockingDrop {
                entered: Some(entered_tx),
                release: native_release,
            };
            let _ = ready.send(Ok(()));
            run_until_cancelled(worker);
        })
        .await
        .unwrap();
        let original = slot.current().unwrap();
        assert_eq!(
            slot.start(|_, _| panic!("a second worker must not run"))
                .await,
            Err(SystemAudioCaptureError::AlreadyRunning)
        );
        assert!(tokio::time::timeout(Duration::from_millis(30), slot.stop())
            .await
            .is_err());
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();
        assert!(original.cancelled());
        assert!(!original.finished());
        assert_eq!(
            slot.start(|_, _| panic!("native drop still owns the slot"))
                .await,
            Err(SystemAudioCaptureError::PreviousCaptureStopping)
        );
        release.release();
        await_stopped(&slot).await;
        assert!(original.finished());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn restart_wait_fails_without_releasing_a_blocked_native_owner() {
        let slot = WorkerSlot::<()>::default();
        let release = Arc::new(Gate::default());
        let _release_on_failure = ReleaseOnDrop(Arc::clone(&release));
        let native_release = Arc::clone(&release);
        let (entered_tx, entered_rx) = oneshot::channel();
        slot.start(move |worker, ready| {
            let _native = BlockingDrop {
                entered: Some(entered_tx),
                release: native_release,
            };
            let _ = ready.send(Ok(()));
            run_until_cancelled(worker);
        })
        .await
        .unwrap();
        let original = slot.current().unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(30), slot.stop())
            .await
            .is_err());
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();

        // AudioCapture::start releases previous backends before starting the
        // selected source. This wait must return an error while native Drop is
        // blocked, rather than waiting forever before WorkerSlot::reserve.
        let restart = async {
            wait_for_previous_capture_release(slot.stop(), Duration::from_millis(30)).await?;
            slot.start(|_, _| panic!("native drop still owns the slot"))
                .await
        };
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), restart)
                .await
                .expect("restart must return the bounded release error"),
            Err(SystemAudioCaptureError::PreviousCaptureStopping)
        );
        assert!(Arc::ptr_eq(&original, &slot.current().unwrap()));
        assert!(original.cancelled());
        assert!(!original.finished());

        release.release();
        wait_for_previous_capture_release(slot.stop(), Duration::from_secs(2))
            .await
            .unwrap();
        assert!(original.finished());
        slot.start(|worker, ready| {
            let _ = ready.send(Ok(()));
            run_until_cancelled(worker);
        })
        .await
        .unwrap();
        assert!(!Arc::ptr_eq(&original, &slot.current().unwrap()));
        await_stopped(&slot).await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancelling_a_pending_start_keeps_ownership_until_its_worker_releases() {
        let slot = Arc::new(WorkerSlot::<AtomicUsize>::default());
        let release = Arc::new(Gate::default());
        let _release_on_failure = ReleaseOnDrop(Arc::clone(&release));
        let native_release = Arc::clone(&release);
        let (entered_tx, entered_rx) = oneshot::channel();
        let starter = Arc::clone(&slot);
        let starting = tokio::spawn(async move {
            starter
                .start(move |worker, ready| {
                    let _ = entered_tx.send(());
                    native_release.wait();
                    if worker.cancelled() {
                        let _ = ready.send(Err(SystemAudioCaptureError::StartCancelled));
                        return;
                    }
                    worker.data.fetch_add(1, Ordering::SeqCst);
                    let _ = ready.send(Ok(()));
                })
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();
        let original = slot.current().unwrap();
        starting.abort();
        assert!(starting.await.unwrap_err().is_cancelled());
        assert!(original.cancelled());
        assert!(!original.finished());
        assert_eq!(
            slot.start(|_, _| panic!("cancelled native build still owns the slot"))
                .await,
            Err(SystemAudioCaptureError::PreviousCaptureStopping)
        );
        release.release();
        await_stopped(&slot).await;
        assert_eq!(original.data.load(Ordering::SeqCst), 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_failed_start_must_finish_native_cleanup_before_restart() {
        let slot = WorkerSlot::<()>::default();
        let release = Arc::new(Gate::default());
        let _release_on_failure = ReleaseOnDrop(Arc::clone(&release));
        let native_release = Arc::clone(&release);
        assert_eq!(
            slot.start(move |_, ready| {
                let _native = BlockingDrop {
                    entered: None,
                    release: native_release,
                };
                let _ = ready.send(Err(SystemAudioCaptureError::NativeStartFailed));
            })
            .await,
            Err(SystemAudioCaptureError::NativeStartFailed)
        );
        let failed = slot.current().unwrap();
        assert_eq!(
            slot.start(|_, _| panic!("failed stream has not dropped"))
                .await,
            Err(SystemAudioCaptureError::PreviousCaptureStopping)
        );
        release.release();
        await_stopped(&slot).await;
        slot.start(|worker, ready| {
            let _ = ready.send(Ok(()));
            run_until_cancelled(worker);
        })
        .await
        .unwrap();
        let replacement = slot.current().unwrap();
        assert!(!Arc::ptr_eq(&failed, &replacement));
        failed.cancel();
        assert!(!replacement.cancelled());
        await_stopped(&slot).await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn repeated_stop_and_slot_drop_do_not_create_or_join_workers() {
        let slot = WorkerSlot::<()>::default();
        slot.stop().await;
        slot.stop().await;
        assert!(slot.current().is_none());
        slot.start(|worker, ready| {
            let _ = ready.send(Ok(()));
            run_until_cancelled(worker);
        })
        .await
        .unwrap();
        let original = slot.current().unwrap();
        await_stopped(&slot).await;
        slot.stop().await;
        assert!(Arc::ptr_eq(&original, &slot.current().unwrap()));
        assert!(original.finished());

        let release = Arc::new(Gate::default());
        let _release_on_failure = ReleaseOnDrop(Arc::clone(&release));
        let native_release = Arc::clone(&release);
        slot.start(move |worker, ready| {
            let _native = BlockingDrop {
                entered: None,
                release: native_release,
            };
            let _ = ready.send(Ok(()));
            run_until_cancelled(worker);
        })
        .await
        .unwrap();
        let last = slot.current().unwrap();
        drop(slot);
        assert!(last.cancelled());
        assert!(!last.finished());
        release.release();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !last.finished() {
                tokio::time::sleep(POLL_INTERVAL).await;
            }
        })
        .await
        .unwrap();
    }

    #[test]
    fn silence_tail_padder_emits_bounded_tail_only_after_audible_pcm_stops() {
        let mut padder = SilenceTailPadder::default();
        let t0 = Instant::now();
        // Idle capture emits nothing.
        assert!(padder.poll_silence_frame(16_000, t0 + Duration::from_secs(5)).is_none());

        // Silent PCM alone does not arm the padder.
        padder.observe_pcm(&vec![0u8; 3200], t0);
        assert!(padder.poll_silence_frame(16_000, t0 + Duration::from_secs(1)).is_none());

        // Audible PCM arms the padder; emits nothing before 400ms trigger.
        let mut speech = vec![0u8; 3200];
        speech[0..2].copy_from_slice(&1000i16.to_le_bytes());
        padder.observe_pcm(&speech, t0);
        assert!(padder
            .poll_silence_frame(16_000, t0 + Duration::from_millis(399))
            .is_none());

        // Emits exactly 12 x 100ms frames paced at 100ms, then stops.
        let mut emitted = 0usize;
        for step in 0..20 {
            let now = t0 + Duration::from_millis(400 + step * 100);
            if let Some(frame) = padder.poll_silence_frame(16_000, now) {
                assert_eq!(frame.len(), 3200);
                assert!(frame.iter().all(|&b| b == 0));
                emitted += 1;
            }
        }
        assert_eq!(emitted, SILENCE_TAIL_FRAMES);
        assert!(padder
            .poll_silence_frame(16_000, t0 + Duration::from_secs(10))
            .is_none());
    }
}
