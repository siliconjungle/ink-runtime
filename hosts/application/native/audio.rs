//! Bounded PCM mixer. No blocking I/O or heap allocation in the render callback.
use crate::{assets, pcm};
#[cfg(feature = "application-proof")]
#[path = "audio_check.rs"]
pub mod check;
use cpal::{
    traits::{DeviceTrait, HostTrait, StreamTrait},
    FromSample, SizedSample,
};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
const MAX: usize = 32;
struct Voice {
    id: u32,
    clip: pcm::Pcm<'static>,
    gain: f32,
    looping: bool,
    pos: f64,
}
impl Voice {
    fn value(&self, index: usize, side: usize) -> f32 {
        let channels = self.clip.channels as usize;
        let offset = 2 * (index * channels + side.min(channels - 1));
        let bytes = self.clip.samples;
        i16::from_le_bytes([bytes[offset], bytes[offset + 1]]) as f32 * (self.gain / 32768.0)
    }
    fn sample(&mut self, rate: u32) -> ([f32; 2], bool) {
        let length = self.clip.samples.len() / (2 * self.clip.channels as usize);
        let index = self.pos.floor() as usize;
        let frac = (self.pos - index as f64) as f32;
        let end = index + 1 == length;
        let next = if end {
            if self.looping {
                0
            } else {
                index
            }
        } else {
            index + 1
        };
        let frame = [0, 1]
            .map(|side| self.value(index, side) * (1.0 - frac) + self.value(next, side) * frac);
        self.pos += self.clip.rate as f64 / rate as f64;
        let done = self.pos >= length as f64;
        if done && self.looping {
            self.pos %= length as f64;
        }
        (frame, done && !self.looping)
    }
}
#[derive(Default)]
struct Mixer {
    voices: [Option<Voice>; MAX],
    ended: [Option<u32>; MAX],
}
fn gain(g: f32) -> Result<f32, String> {
    if (0.0..=1.0).contains(&g) {
        Ok(g)
    } else {
        Err("invalid audio gain".into())
    }
}
impl Mixer {
    fn index(&self, id: u32) -> Option<usize> {
        self.voices
            .iter()
            .position(|v| v.as_ref().is_some_and(|v| v.id == id))
    }
    fn start(
        &mut self,
        id: u32,
        clip: pcm::Pcm<'static>,
        volume: f32,
        looping: bool,
    ) -> Result<(), String> {
        let pos = self
            .index(id)
            .or_else(|| self.voices.iter().position(Option::is_none))
            .ok_or("audio voice limit reached")?;
        self.voices[pos] = Some(Voice {
            id,
            clip,
            gain: gain(volume)?,
            looping,
            pos: 0.0,
        });
        Ok(())
    }
    fn stop(&mut self, id: u32) {
        if let Some(n) = self.index(id) {
            self.voices[n] = None;
        }
    }
    fn mix<T: SizedSample + FromSample<f32>>(
        &mut self,
        buffer: &mut [T],
        rate: u32,
        channels: usize,
    ) {
        for frame in buffer.chunks_exact_mut(channels) {
            let mut left = 0.0;
            let mut right = 0.0;
            for slot in &mut self.voices {
                if let Some(v) = slot {
                    let ([l, r], done) = v.sample(rate);
                    left += l;
                    right += r;
                    if done {
                        if let Some(event) = self.ended.iter_mut().find(|e| e.is_none()) {
                            *event = Some(v.id);
                        }
                        *slot = None;
                    }
                }
            }
            for (i, out) in frame.iter_mut().enumerate() {
                let value = match (channels, i) {
                    (1, _) => 0.5 * (left + right),
                    (_, 0) => left,
                    (_, 1) => right,
                    _ => 0.0,
                };
                *out = T::from_sample(value.clamp(-1.0, 1.0));
            }
        }
    }
}
#[derive(Default)]
pub struct Audio {
    stream: Option<cpal::Stream>,
    mixer: Arc<Mutex<Mixer>>,
    lost: Arc<AtomicBool>,
    #[cfg(feature = "application-proof")]
    measurements: Option<Arc<check::Measurements>>,
}
impl Audio {
    fn open(&mut self) -> Result<(), String> {
        if self.stream.is_some() {
            return Ok(());
        }
        let device = cpal::default_host()
            .default_output_device()
            .ok_or("no default audio output")?;
        let preferred = device.default_output_config().map_err(|e| e.to_string())?;
        let config = preferred.config();
        let stream = match preferred.sample_format() {
            cpal::SampleFormat::F32 => self.build::<f32>(&device, &config)?,
            cpal::SampleFormat::F64 => self.build::<f64>(&device, &config)?,
            cpal::SampleFormat::I16 => self.build::<i16>(&device, &config)?,
            cpal::SampleFormat::I32 => self.build::<i32>(&device, &config)?,
            cpal::SampleFormat::U16 => self.build::<u16>(&device, &config)?,
            cpal::SampleFormat::U32 => self.build::<u32>(&device, &config)?,
            _ => return Err("unsupported output sample format".into()),
        };
        stream.play().map_err(|e| e.to_string())?;
        self.stream = Some(stream);
        Ok(())
    }
    fn build<T: SizedSample + FromSample<f32>>(
        &self,
        device: &cpal::Device,
        config: &cpal::StreamConfig,
    ) -> Result<cpal::Stream, String> {
        let mixer = self.mixer.clone();
        #[cfg(feature = "application-proof")]
        let measurements = self.measurements.clone();
        let lost = self.lost.clone();
        let channels = config.channels as usize;
        let rate = config.sample_rate.0;
        if channels == 0 || rate == 0 {
            return Err("invalid audio device".into());
        }
        device
            .build_output_stream(
                config,
                move |data: &mut [T], _info| {
                    if let Ok(mut mixer) = mixer.try_lock() {
                        mixer.mix(data, rate, channels);
                    } else {
                        data.fill(T::from_sample(0.0));
                    }
                    #[cfg(feature = "application-proof")]
                    if let Some(observer) = &measurements {
                        let silent = T::from_sample(0.0);
                        let signal = data.iter().any(|x| *x != silent);
                        // Silence is written before any instrumentation.
                        data.fill(silent);
                        observer.note(rate, channels, data.len(), signal, _info);
                    }
                },
                move |_| lost.store(true, Ordering::Release),
                None,
            )
            .map_err(|e| e.to_string())
    }
    pub fn play(&mut self, id: u32, name: &str, volume: f32, looping: bool) -> Result<(), String> {
        gain(volume)?;
        let clip = pcm::read(assets::bytes(name, Some("audio"))?)?;
        self.open()?;
        self.mixer
            .lock()
            .map_err(|_| "audio mixer failed")?
            .start(id, clip, volume, looping)
    }
    pub fn volume(&mut self, id: u32, value: f32) -> Result<(), String> {
        let mut mixer = self.mixer.lock().map_err(|_| "audio mixer failed")?;
        let i = mixer.index(id).ok_or("unknown audio voice")?;
        mixer.voices[i].as_mut().unwrap().gain = gain(value)?;
        Ok(())
    }
    pub fn stop(&mut self, id: u32) -> Result<(), String> {
        self.mixer
            .lock()
            .map_err(|_| "audio mixer failed")?
            .stop(id);
        Ok(())
    }
    pub fn poll(&mut self) -> Result<[Option<u32>; MAX], String> {
        if self.lost.swap(false, Ordering::AcqRel) {
            self.stream = None;
            *self.mixer.lock().map_err(|_| "audio mixer failed")? = Mixer::default();
            return Err("audio output lost, stopped active voices".into());
        }
        let mut mixer = self.mixer.lock().map_err(|_| "audio mixer failed")?;
        Ok(std::mem::take(&mut mixer.ended))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mono_stereo_gain_end_and_limit() {
        let mut m = Mixer::default();
        let clip = pcm::Pcm {
            channels: 1,
            rate: 48000,
            samples: &[0, 64, 0, 128],
        };
        m.start(2, clip, 0.5, false).unwrap();
        let mut out = [1.0f32; 6];
        m.mix(&mut out, 48000, 2);
        assert_eq!(out, [0.25, 0.25, -0.5, -0.5, 0.0, 0.0]);
        assert_eq!(m.ended[0], Some(2));
        m.start(2, clip, 1.0, true).unwrap();
        m.mix(&mut out, 96000, 1);
        assert_eq!(out, [0.5, -0.25, -1.0, -0.25, 0.5, -0.25]);
        m.stop(2);
        assert!(m.start(1, clip, f32::NAN, false).is_err());
        for i in 0..MAX {
            m.start(i as u32, clip, 1.0, true).unwrap();
        }
        assert!(m.start(128, clip, 1.0, true).is_err());
        m.start(0, clip, 0.0, true).unwrap();
    }
}
