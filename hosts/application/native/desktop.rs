use crate::{
    assets,
    audio::Audio,
    gpu::{DrawError, Renderer},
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

// Only the native picker owns a path. Names in requests are suggestions,
// never arguments to filesystem APIs. Do not include OS paths in errors.
fn transfer_file(v: &Value) -> Result<Vec<u32>, &'static str> {
    let save = match v["operation"].as_str() {
        Some("open") => false,
        Some("save") => true,
        _ => return Err("Invalid file operation"),
    };
    let name = v["name"].as_str().ok_or("Invalid file name")?;
    let (stem, ext) = name.split_once('.').ok_or("Invalid file name")?;
    if !(1..=64).contains(&stem.len())
        || !stem.as_bytes()[0].is_ascii_alphanumeric()
        || !stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        || !(1..=12).contains(&ext.len())
        || !ext.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return Err("Invalid file name");
    }
    let data = v["bytes"].as_array().ok_or("Invalid file bytes")?;
    if data.len() > crate::storage::MAX || (!save && !data.is_empty()) {
        return Err("Invalid file size");
    }
    let bytes = data.iter().map(|n| n.as_u64().and_then(|x| u8::try_from(x).ok())
        .ok_or("Invalid file byte")).collect::<Result<Vec<_>, _>>()?;
    let include_name = !save && v["includeName"].as_bool() == Some(true);
    pick_file(save, name, &bytes, include_name)
}

// FIL1 is outside the byte range of legacy replies. Packing the file into
// little-endian words keeps a full-size document within the input budget.
#[cfg(any(test, target_os = "macos"))]
fn selected_file(data: &[u8], basename: Option<&str>) -> Vec<u32> {
    let Some(name) = basename.filter(|name| {
        !name.is_empty() && name.len() <= 1024 && *name != "." && *name != ".."
            && !name.bytes().any(|b| b.is_ascii_control() || matches!(b, b'/' | b'\\'))
    }) else {
        return data.iter().copied().map(u32::from).collect();
    };
    let mut words = Vec::with_capacity(3 + name.len() + data.len().div_ceil(4));
    words.extend([0x314c4946, name.len() as u32, data.len() as u32]);
    words.extend(name.bytes().map(u32::from));
    for chunk in data.chunks(4) {
        let mut bytes = [0u8; 4];
        bytes[..chunk.len()].copy_from_slice(chunk);
        words.push(u32::from_le_bytes(bytes));
    }
    words
}

#[test]
fn picker_metadata_is_opt_in_and_cannot_include_a_directory() {
    let data = [128, 0, 127, 255, 65];
    let raw = [128u32, 0, 127, 255, 65];
    for name in [None, Some(""), Some("../a"), Some("x\\a"), Some("x\ny"), Some("..")] {
        assert_eq!(selected_file(&data, name), raw);
    }
    assert_eq!(selected_file(&data, Some("É.ink")),
        [0x314c4946, 6, 5, 195, 137, 46, 105, 110, 107, 0xff7f0080, 65]);
    assert!(selected_file(&vec![255; crate::storage::MAX], Some("max")).len() <= crate::storage::MAX);
}

#[cfg(target_os = "macos")]
fn pick_file(save: bool, name: &str, bytes: &[u8], include_name: bool) -> Result<Vec<u32>, &'static str> {
    use std::fs::{File, OpenOptions};
    use std::io::{Read, Write};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::process::Command;
    // Fixed Standard Additions dialogs only. The suggested name is passed
    // as data, never interpolated into code or evaluated by a shell.
    let picker = if save {
        r#"on run argv
            try
                return POSIX path of (choose file name with prompt "Export to a new file" default name (item 1 of argv))
            on error number -128
                return ""
            end try
        end run"#
    } else {
        r#"on run argv
            try
                return POSIX path of (choose file with prompt (item 1 of argv))
            on error number -128
                return ""
            end try
        end run"#
    };
    let prompt = if save { name } else if include_name {
        "Open a file and share its name (up to 4 MiB)"
    } else { "Open a file (up to 4 MiB)" };
    let output = Command::new("/usr/bin/osascript").args(["-e", picker, prompt])
        .output().map_err(|_| "File picker unavailable")?;
    if !output.status.success() {
        return Err("File picker unavailable");
    }
    let result = std::str::from_utf8(&output.stdout).map_err(|_| "Invalid file selection")?;
    let path = result.strip_suffix('\n').ok_or("Invalid file selection")?;
    if path.is_empty() {
        return Err("File cancelled");
    }
    if !std::path::Path::new(path).is_absolute() || path.contains('\n') || path.contains('\r') {
        return Err("Invalid file selection");
    }
    if save {
        // Never follow a link or replace an existing document on export.
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600)
            .open(path).map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => "Choose a new file name",
                _ => "Cannot create file",
            })?;
        file.write_all(bytes).and_then(|_| file.sync_all()).map_err(|_| "Cannot write file")?;
        return Ok(Vec::new());
    }
    let metadata = std::fs::symlink_metadata(path).map_err(|_| "Cannot read file")?;
    if !metadata.is_file() {
        return Err("Choose a regular file");
    }
    let max = crate::storage::MAX as u64;
    if metadata.len() > max {
        return Err("File exceeds 4 MiB");
    }
    let file = File::open(path).map_err(|_| "Cannot open file")?;
    let opened = file.metadata().map_err(|_| "Cannot read file")?;
    if !opened.is_file() || metadata.dev() != opened.dev() || metadata.ino() != opened.ino() {
        return Err("File selection changed");
    }
    let mut data = Vec::new();
    file.take(max + 1).read_to_end(&mut data).map_err(|_| "Cannot read file")?;
    if data.len() as u64 != metadata.len() {
        return Err("File changed while reading");
    }
    let basename = if include_name {
        std::path::Path::new(path).file_name().and_then(|n| n.to_str())
    } else { None };
    Ok(selected_file(&data, basename))
}

#[cfg(not(target_os = "macos"))]
fn pick_file(_: bool, _: &str, _: &[u8], _: bool) -> Result<Vec<u32>, &'static str> {
    Err("File picker unavailable")
}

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
    #[cfg(target_os = "macos")]
    focus: Focus,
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

// Consume only the opt-in protocol, after the existing event sink accepts it.
// Empty controls dismiss the current focus without speaking a blank string.
#[cfg(any(target_os = "macos", test))]
#[derive(Default)]
struct Focus(String);

#[cfg(any(target_os = "macos", test))]
impl Focus {
    fn update(&mut self, event: &Value) -> Option<&str> {
        let message = event.get("value")?;
        if message.get("protocol")?.as_str()? != "ink.focus.v1" {
            return None;
        }
        let controls = message.get("controls")?.as_array()?;
        let mut lines = Vec::new();
        for item in controls {
            let seat = id(&item["seat"]).ok()?;
            let position = id(&item["position"]).ok()?;
            let total = id(&item["total"]).ok()?;
            let label = item["label"].as_str()?;
            if label.is_empty() {
                return None;
            }
            let player = if seat != 0 || controls.len() > 1 {
                format!("Player {}", u64::from(seat) + 1)
            } else {
                String::new()
            };
            let order = if position > 0 && total > 1 {
                format!("{position} of {total}")
            } else {
                String::new()
            };
            let fields = [
                player.as_str(), item["surface"].as_str()?, label,
                item["role"].as_str()?, item["value"].as_str()?,
                order.as_str(), item["hint"].as_str()?,
            ];
            lines.push(fields.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", "));
        }
        let text = lines.join(". ");
        if self.0 == text {
            return None;
        }
        self.0 = text;
        (!self.0.is_empty()).then_some(self.0.as_str())
    }
}

#[test]
fn live_focus_changes_and_dismissal() {
    let mut focus = Focus::default();
    let mut event = json!({"value":{"protocol":"ink.focus.v1","controls":[{
        "seat":0,"surface":"Audio","role":"slider","label":"Volume",
        "value":"75%","hint":"","position":1,"total":3
    }]}});
    assert_eq!(focus.update(&event), Some("Audio, Volume, slider, 75%, 1 of 3"));
    assert_eq!(focus.update(&event), None);
    event["value"]["controls"][0]["value"] = json!("80%");
    assert_eq!(focus.update(&event), Some("Audio, Volume, slider, 80%, 1 of 3"));
    assert_eq!(focus.update(&json!({"value":{"protocol":"ink.frame.v1"}})), None);
    assert_eq!(focus.update(&event), None);
    let clear = json!({"value":{"protocol":"ink.focus.v1","controls":[]}});
    assert_eq!(focus.update(&clear), None);
    assert!(focus.update(&event).is_some());
}

// AppKit's application-level announcement leaves first responder untouched.
// Called only on the live winit event-loop thread after window creation.
#[cfg(target_os = "macos")]
fn announce(text: &str) {
    use std::ffi::c_void;
    use std::ptr::{addr_of, null};
    type Object = *const c_void;

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {
        static NSApp: Object;
        static NSAccessibilityAnnouncementRequestedNotification: Object;
        static NSAccessibilityAnnouncementKey: Object;
        static NSAccessibilityPriorityKey: Object;
        fn NSAccessibilityPostNotificationWithUserInfo(app: Object, name: Object, info: Object);
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        // Only the addresses of these opaque callback tables are passed to CF.
        static kCFTypeDictionaryKeyCallBacks: u8;
        static kCFTypeDictionaryValueCallBacks: u8;
        fn CFStringCreateWithBytes(
            allocator: Object, bytes: *const u8, len: isize, encoding: u32, external: u8,
        ) -> Object;
        fn CFNumberCreate(allocator: Object, kind: isize, value: Object) -> Object;
        fn CFDictionaryCreate(
            allocator: Object, keys: *const Object, values: *const Object, count: isize,
            key_callbacks: Object, value_callbacks: Object,
        ) -> Object;
        fn CFRelease(value: Object);
    }
    // SAFETY: NSString, NSNumber and NSDictionary are toll-free bridged.
    // CF copies the borrowed bytes and number and retains both dictionary
    // entries. Balance each successful Create even on allocation failure.
    unsafe {
        if NSApp.is_null() {
            return;
        }
        let string = CFStringCreateWithBytes(null(), text.as_ptr(), text.len() as isize, 0x08000100, 0);
        if string.is_null() {
            return;
        }
        let medium: i32 = 50; // NSAccessibilityPriorityMedium
        let number = CFNumberCreate(null(), 3, addr_of!(medium).cast()); // kCFNumberSInt32Type
        if !number.is_null() {
            let keys = [NSAccessibilityAnnouncementKey, NSAccessibilityPriorityKey];
            let values = [string, number];
            let info = CFDictionaryCreate(
                null(), keys.as_ptr(), values.as_ptr(), 2,
                addr_of!(kCFTypeDictionaryKeyCallBacks).cast(),
                addr_of!(kCFTypeDictionaryValueCallBacks).cast(),
            );
            if !info.is_null() {
                NSAccessibilityPostNotificationWithUserInfo(
                    NSApp, NSAccessibilityAnnouncementRequestedNotification, info,
                );
                CFRelease(info);
            }
            CFRelease(number);
        }
        CFRelease(string);
    }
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
            if let Some(win) = &self.window {
                self.input.display_scale(win);
            }
            self.input.packet(self.model.version() as u32, dt)
        };
        let frame = if self.trace.is_some() {
            self.model.step(&input, |_| Ok(()))?
        } else {
            let frame = self.model.step(&input, |event| {
                if event["value"]["protocol"] == "ink.files.v1" {
                    return Ok(());
                }
                model::stdout_event(event)?;
                #[cfg(target_os = "macos")]
                if let Some(text) = self.focus.update(event) {
                    announce(text);
                }
                Ok(())
            })?;
            // Only the committed frame can request a dialog. Acknowledging
            // an older event on restore or replay must not reopen a file.
            let mut gesture = input.events.iter().any(|e| {
                matches!(e.kind.as_str(), "Key" | "Button")
                    && e.value["down"] == true && e.value["repeat"] != true
            });
            for event in &frame.events {
                let v = &event["value"];
                if v["protocol"] == "ink.resolution.v1" {
                    if let Ok(token) = id(&v["scaleToken"]) {
                        self.input.watch_scale(token);
                    }
                }
                if v["protocol"] != "ink.files.v1" {
                    continue;
                }
                let Ok(token) = id(&v["token"]) else {
                    self.input.fault("File", "Invalid file token");
                    continue;
                };
                let result = if gesture {
                    gesture = false;
                    let transfer = transfer_file(v);
                    self.last = Some(Instant::now());
                    match transfer {
                        Ok(bytes) => json!({"Ok":bytes}),
                        Err(reason) => json!({"Err":reason}),
                    }
                } else {
                    json!({"Err":"File action required"})
                };
                self.input.emit("Completion", json!({"token":token,"result":result}));
            }
            frame
        };
        if let Err(e) = self
            .renderer
            .as_mut()
            .unwrap()
            .requests(&frame.events, frame.present)
        {
            self.input.fault("Resolution", &e);
        }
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
        match graphics.try_submit(frame.present, false) {
            Ok(()) => {}
            Err(DrawError::Fatal(error)) => return Err(error),
            Err(DrawError::Interrupted(error)) => {
                self.input.emit("Device", json!(false));
                self.input.fault("Present", &error);
                graphics.recover()?;
                graphics.submit(frame.present)?;
                self.input.emit("Device", json!(true));
                // Exclude the recovery pause from the next simulation tick.
                self.last = None;
            }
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
        #[cfg(target_os = "macos")]
        focus: Focus::default(),
    };
    events.run_app(&mut desktop).map_err(|e| e.to_string())?;
    desktop.failure.map_or(Ok(()), Err)
}
