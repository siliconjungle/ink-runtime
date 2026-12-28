use crate::{
    assets,
    audio::Audio,
    gpu::Renderer,
    input::Inputs,
    manifest,
    model::{self, Command, Input, Model},
    storage::Storage,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};
use winit::{
    application::ApplicationHandler,
    dpi::LogicalSize,
    event::{DeviceEvent, DeviceId, WindowEvent},
    event_loop::{ActiveEventLoop, ControlFlow, EventLoop},
    window::{Window, WindowId},
};

struct Desktop {
    model: Model,
    renderer: Option<Renderer>,
    window: Option<Arc<Window>>,
    input: Inputs,
    audio: Audio,
    storage: Result<Storage, String>,
    last: Option<Instant>,
    wake: Instant,
    interval: Duration,
    failure: Option<String>,
    trace: Option<VecDeque<Input>>,
    prefetched: BTreeSet<String>,
    suspended: bool,
}
fn frame_interval(timed: bool, millihertz: Option<u32>) -> Duration {
    // Legacy applications count host calls. Only elapsed-time applications
    // can safely consume additional input packets on faster displays.
    match millihertz {
        Some(rate) if timed && (60_001..=1_000_000).contains(&rate) => {
            Duration::from_nanos(1_000_000_000_000 / u64::from(rate))
        }
        _ => Duration::from_nanos(16_666_667),
    }
}

fn display_interval(window: &Window) -> Duration {
    let rate = window
        .current_monitor()
        .and_then(|m| m.refresh_rate_millihertz());
    frame_interval(crate::binding::TIMED, rate)
}

#[test]
fn only_timed_hosts_follow_high_refresh_displays() {
    let old = Duration::from_nanos(16_666_667);
    for rate in [None, Some(0), Some(59_940), Some(60_000), Some(u32::MAX)] {
        assert_eq!(frame_interval(true, rate), old);
    }
    assert_eq!(frame_interval(false, Some(240_000)), old);
    assert_eq!(frame_interval(true, Some(120_000)).as_nanos(), 8_333_333);
    assert_eq!(frame_interval(true, Some(240_000)).as_nanos(), 4_166_666);
}

fn text(v: &Value) -> Result<&str, String> {
    v.as_str().ok_or("expected string effect parameter".into())
}
fn id(v: &Value) -> Result<u32, String> {
    v.as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or("expected u32 effect parameter".into())
}
fn flag(v: &Value) -> Result<bool, String> {
    v.as_bool()
        .ok_or("expected boolean effect parameter".into())
}
fn volume(v: &Value) -> Result<f32, String> {
    v.as_f64()
        .map(|v| v as f32)
        .ok_or("expected audio gain".into())
}

impl Desktop {
    fn open(&mut self, events: &ActiveEventLoop) -> Result<(), String> {
        if self.window.is_some() {
            return Ok(());
        }
        let settings = manifest();
        let size = LogicalSize::new(
            id(&settings["size"]["width"])?,
            id(&settings["size"]["height"])?,
        );
        let attrs = Window::default_attributes()
            .with_title(text(&settings["title"])?)
            .with_inner_size(size)
            .with_visible(self.trace.is_none());
        let win = Arc::new(events.create_window(attrs).map_err(|e| e.to_string())?);
        win.set_ime_allowed(true);
        self.renderer = Some(Renderer::new(Some(win.clone()))?);
        self.input.resize(&win);
        self.input.emit("Visible", json!(self.trace.is_none()));
        self.input.emit("PointerLocked", json!(false));
        self.window = Some(win);
        Ok(())
    }
    fn complete(&mut self, kind: &str, v: &Value) -> Result<Vec<u8>, String> {
        if kind == "Stream" {
            return assets::stream(v);
        }
        let storage = self.storage.as_mut().map_err(|e| e.clone())?;
        let key = text(&v["key"])?;
        if kind == "Store" {
            let values = v["bytes"].as_array().ok_or("expected bytes")?;
            if values.len() > crate::storage::MAX {
                return Err(format!("expected at most {} bytes", crate::storage::MAX));
            }
            let bytes = values
                .iter()
                .map(|b| u8::try_from(id(b)?).map_err(|_| "invalid stored byte".into()))
                .collect::<Result<Vec<_>, String>>()?;
            storage.store(key, &bytes)?;
            return Ok(vec![]);
        }
        let (bytes, recovered) = storage.load(key)?;
        if recovered {
            self.input
                .fault("Load", "Restored prior storage generation");
        }
        Ok(bytes)
    }
    fn execute(&mut self, kind: &str, v: &Value) -> Result<(), String> {
        let win = self.window.as_ref().ok_or("inactive window")?;
        match kind {
            "Title" => win.set_title(text(v)?),
            "CursorVisible" => win.set_cursor_visible(flag(v)?),
            "PointerLock" => self.input.lock(win, flag(v)?)?,
            "Play" => self.audio.play(
                id(&v["id"])?,
                text(&v["asset"])?,
                volume(&v["gain"])?,
                flag(&v["looping"])?,
            )?,
            "Stop" => self.audio.stop(id(v)?)?,
            "Volume" => self.audio.volume(id(&v["id"])?, volume(&v["gain"])?)?,
            "Store" | "Load" | "Stream" => {
                let result = match self.complete(kind, v) {
                    Ok(values) => json!({"Ok":values}),
                    Err(e) => json!({"Err":e}),
                };
                self.input.emit(
                    "Completion",
                    json!({"token":id(&v["token"])?,"result":result}),
                );
            }
            "Prefetch" | "Release" => {
                let name = text(v)?;
                if kind == "Prefetch" {
                    assets::verify(name)?;
                    self.prefetched.insert(name.into());
                } else {
                    assets::entry(name, None)?;
                    self.prefetched.remove(name);
                }
                self.input
                    .emit("Asset", json!({"name":name,"resident":kind=="Prefetch"}));
            }
            _ => return Err(format!("unknown application command {kind}")),
        }
        Ok(())
    }
    fn tick(&mut self) -> Result<bool, String> {
        let now = Instant::now();
        let dt = self
            .last
            .replace(now)
            .map_or(0.0, |last| now.duration_since(last).as_secs_f32());
        if self.trace.is_none() {
            match self.audio.poll() {
                Ok(ended) => {
                    for id in ended.into_iter().flatten() {
                        self.input.emit("AudioEnded", json!(id));
                    }
                }
                Err(e) => self.input.fault("Audio", &e),
            }
        }
        let input = if let Some(trace) = &mut self.trace {
            if let Some(packet) = trace.pop_front() {
                packet
            } else {
                return Ok(false);
            }
        } else {
            self.input.packet(self.model.version() as u32, dt)
        };
        let frame = if self.trace.is_some() {
            self.model.step(&input, |_| Ok(()))?
        } else {
            self.model.step(&input, model::stdout_event)?
        };
        let mut running = true;
        for effect in frame.commands {
            let (operation, outcome) = match effect {
                Command::Quit => {
                    running = false;
                    break;
                }
                Command::Upload(name, words) => (
                    "Upload",
                    self.renderer.as_mut().unwrap().upload(&name, &words),
                ),
                Command::Effect("Subview", regions) => {
                    ("Subview", self.renderer.as_mut().unwrap().subview(&regions))
                }
                Command::Effect(kind, v) if self.trace.is_none() => (kind, self.execute(kind, &v)),
                Command::Effect(..) => continue,
            };
            if let Err(e) = outcome {
                self.input.fault(operation, &e);
            }
        }
        let graphics = self.renderer.as_mut().ok_or("inactive renderer")?;
        if let Err(error) = graphics.submit(frame.present) {
            self.input.emit("Device", json!(false));
            self.input.fault("Present", &error);
            graphics.recover()?;
            self.input.emit("Device", json!(true));
            graphics.submit(frame.present)?;
        }
        if !running || self.trace.as_ref().is_some_and(VecDeque::is_empty) {
            graphics.finish()?;
            if self.trace.is_some() {
                use sha2::{Digest, Sha256};
                let snapshot = self.model.checkpoint()?;
                println!(
                    "{}",
                    json!({"adapter":graphics.info(),"steps":self.model.version(),"snapshot_sha256":format!("{:x}",Sha256::digest(snapshot))})
                );
            }
            return Ok(false);
        }
        self.wake = now + self.interval;
        Ok(true)
    }
    fn fail(&mut self, events: &ActiveEventLoop, error: String) {
        self.failure = Some(error);
        events.exit();
    }
}
impl ApplicationHandler for Desktop {
    fn resumed(&mut self, events: &ActiveEventLoop) {
        self.suspended = false;
        if let Err(e) = self.open(events) {
            self.fail(events, e);
            return;
        }
        self.last = None;
        if let Some(win) = &self.window {
            self.interval = display_interval(win);
        }
        self.wake = Instant::now();
    }
    fn suspended(&mut self, _: &ActiveEventLoop) {
        self.suspended = true;
        self.last = None;
        self.input.emit("Visible", json!(false));
    }
    fn window_event(&mut self, events: &ActiveEventLoop, id: WindowId, event: WindowEvent) {
        if let Some(win) = &self.window {
            if id != win.id() {
                return;
            }
            if matches!(
                event,
                WindowEvent::Moved(_)
                    | WindowEvent::ScaleFactorChanged { .. }
                    | WindowEvent::Resized(_)
                    | WindowEvent::Focused(true)
            ) {
                self.interval = display_interval(win);
            }
            if let WindowEvent::Resized(size) = &event {
                if let Some(r) = &mut self.renderer {
                    r.resize(size.width, size.height);
                }
            }
            if matches!(event, WindowEvent::Destroyed) {
                events.exit();
                return;
            }
            self.input.window(event, win);
        }
    }
    fn device_event(&mut self, _: &ActiveEventLoop, _: DeviceId, event: DeviceEvent) {
        if let DeviceEvent::MouseMotion { delta } = event {
            self.input.motion(delta);
        }
    }
    fn about_to_wait(&mut self, events: &ActiveEventLoop) {
        if self.suspended || self.window.is_none() {
            events.set_control_flow(ControlFlow::Wait);
            return;
        }
        if Instant::now() >= self.wake {
            match self.tick() {
                Ok(true) => (),
                Ok(false) => {
                    events.exit();
                    return;
                }
                Err(e) => {
                    self.fail(events, e);
                    return;
                }
            }
        }
        events.set_control_flow(ControlFlow::WaitUntil(self.wake));
    }
}

pub fn run(trace: Option<Vec<Input>>) -> Result<(), String> {
    let events = EventLoop::new().map_err(|e| e.to_string())?;
    let mut desktop = Desktop {
        model: Model::new(None)?,
        renderer: None,
        window: None,
        input: Inputs::new(),
        storage: Storage::open(),
        audio: Audio::default(),
        last: None,
        wake: Instant::now(),
        interval: frame_interval(false, None),
        failure: None,
        trace: trace.map(VecDeque::from),
        prefetched: BTreeSet::new(),
        suspended: false,
    };
    events.run_app(&mut desktop).map_err(|e| e.to_string())?;
    desktop.failure.map_or(Ok(()), Err)
}
