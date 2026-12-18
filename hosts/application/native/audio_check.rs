//! Explicit output-only check. The real callback renders a nonzero reference
//! voice, measures it, and submits digital silence. No input device is opened.
use super::*;
use serde_json::{json, Value};
use std::{
    sync::atomic::{AtomicU64, AtomicUsize},
    time::{Duration, Instant},
};

const SLOTS: usize = 512;
pub(super) struct Measurements {
    start: Instant,
    time_us: [AtomicU64; SLOTS],
    delay_us: [AtomicU64; SLOTS],
    callbacks: AtomicUsize,
    rate: AtomicUsize,
    channels: AtomicUsize,
    mixed: AtomicUsize,
    frames: AtomicUsize,
}
impl Measurements {
    fn new() -> Self {
        Self {
            start: Instant::now(),
            time_us: std::array::from_fn(|_| AtomicU64::new(0)),
            delay_us: std::array::from_fn(|_| AtomicU64::new(0)),
            callbacks: AtomicUsize::new(0),
            rate: AtomicUsize::new(0),
            channels: AtomicUsize::new(0),
            mixed: AtomicUsize::new(0),
            frames: AtomicUsize::new(0),
        }
    }
    pub(super) fn note(
        &self,
        rate: u32,
        channels: usize,
        samples: usize,
        signal: bool,
        info: &cpal::OutputCallbackInfo,
    ) {
        let i = self.callbacks.load(Ordering::Relaxed);
        if i >= SLOTS {
            return;
        }
        self.rate.store(rate as usize, Ordering::Relaxed);
        self.channels.store(channels, Ordering::Relaxed);
        self.frames.fetch_add(samples / channels, Ordering::Relaxed);
        if signal {
            self.mixed.fetch_add(1, Ordering::Relaxed);
        }
        self.time_us[i].store(self.start.elapsed().as_micros() as u64, Ordering::Relaxed);
        let t = info.timestamp();
        if let Some(delay) = t.playback.duration_since(&t.callback) {
            self.delay_us[i].store(delay.as_micros() as u64 + 1, Ordering::Relaxed);
        }
        self.callbacks.store(i + 1, Ordering::Release);
    }
    fn report(&self) -> Result<Value, String> {
        let n = self.callbacks.load(Ordering::Acquire);
        let samples = self.mixed.load(Ordering::Relaxed);
        if n < 16 || samples < 8 {
            return Err("too few live audio callbacks with mixed samples".into());
        }
        let times = self.time_us[..n]
            .iter()
            .map(|t| t.load(Ordering::Relaxed))
            .collect::<Vec<_>>();
        let mut intervals = times
            .windows(2)
            .map(|w| w[1].saturating_sub(w[0]))
            .collect::<Vec<_>>();
        let mut delays = self.delay_us[..n]
            .iter()
            .filter_map(|d| d.load(Ordering::Relaxed).checked_sub(1))
            .collect::<Vec<_>>();
        intervals.sort_unstable();
        delays.sort_unstable();
        Ok(
            json!({"callbacks":n,"mixed":samples,"frames":self.frames.load(Ordering::Relaxed),
            "sample_rate":self.rate.load(Ordering::Relaxed),"channels":self.channels.load(Ordering::Relaxed),
            "open_to_first_callback_us":times[0],"interval_median_us":intervals[intervals.len()/2],
            "interval_p95_us":intervals[intervals.len()*95/100],
            "scheduled_output_median_us":delays.get(delays.len()/2)}),
        )
    }
}

fn pass(audio: &mut Audio) -> Result<Value, String> {
    let measurements = Arc::new(Measurements::new());
    audio.measurements = Some(measurements.clone());
    let clip = pcm::Pcm {
        channels: 1,
        rate: 24_000,
        samples: &[0, 64, 0, 192, 0, 32, 0, 224],
    };
    {
        let mut mixer = audio.mixer.lock().map_err(|_| "audio check lock")?;
        mixer.start(1, clip, 0.5, true)?;
        mixer.start(2, clip, 0.5, false)?;
    }
    audio.open()?;
    let mut ended = 0;
    let start = Instant::now();
    while measurements.callbacks.load(Ordering::Acquire) < 96 {
        if start.elapsed() > Duration::from_secs(6) {
            return Err("default output callback timed out".into());
        }
        ended += audio.poll()?.iter().filter(|&&e| e == Some(2)).count();
        std::thread::sleep(Duration::from_millis(5));
    }
    ended += audio.poll()?.iter().filter(|&&e| e == Some(2)).count();
    if ended != 1 {
        return Err("audio completion must occur exactly once".into());
    }
    audio.volume(1, 0.25)?;
    audio.stop(1)?;
    if audio.volume(1, 1.0).is_ok() {
        return Err("stopped voice still present".into());
    }
    measurements.report()
}
pub fn run() -> Result<(), String> {
    let mut audio = Audio::default();
    let initial = pass(&mut audio)?;
    // Deliver the same notification as the stream error handler. Reopen a
    // real stream, without detaching a device or changing system settings.
    audio.lost.store(true, Ordering::Release);
    if audio.poll().is_ok() || audio.stream.is_some() {
        return Err("audio stream loss ignored".into());
    }
    let reopened = pass(&mut audio)?;
    println!(
        "{}",
        json!({"format":"ink-audio-check-v1","silent":true,"completion_once":true,
        "loss":"injected","initial":initial,"reopened":reopened})
    );
    Ok(())
}
