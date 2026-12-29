use crate::model::{Event, Input};
#[cfg(feature = "application-proof")]
#[path = "controller_check.rs"]
pub mod check;
use gilrs::{Axis, Button, EventType, Gilrs};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    time::Instant,
};
use winit::{
    event::{Ime, MouseButton, MouseScrollDelta, WindowEvent},
    keyboard::{KeyCode, ModifiersState, PhysicalKey},
    window::{CursorGrabMode, Window},
};

#[derive(Default, Clone)]
struct Pad {
    axes: [f32; 4],
    buttons: [f32; 17],
}
// gilrs turns hats into virtual button events. On an unmapped device those
// virtual codes may have no reverse mapping in Gamepad::button_data.
#[derive(Default)]
struct Hats(BTreeMap<u32, [f32; 4]>);

impl Hats {
    fn record(&mut self, id: u32, button: Button, value: f32) {
        let index = match button {
            Button::DPadUp => 0,
            Button::DPadDown => 1,
            Button::DPadLeft => 2,
            Button::DPadRight => 3,
            _ => return,
        };
        if self.0.len() < 32 || self.0.contains_key(&id) {
            self.0.entry(id).or_default()[index] = finite(value, 0.0);
        }
    }
    fn remove(&mut self, id: u32) {
        self.0.remove(&id);
    }
}

fn finite(value: f32, min: f32) -> f32 {
    if value.is_finite() {
        value.clamp(min, 1.0)
    } else {
        0.0
    }
}

#[cfg(any(target_os = "linux", test))]
fn trigger(value: Option<f32>) -> f32 {
    // A driver axis is bipolar. Account for the small offset gilrs adds to
    // center odd integer ranges, such as a 0..255 analog trigger.
    let Some(value) = value.filter(|v| v.is_finite()) else {
        return 0.0;
    };
    let pressure = (value + 1.0) * 0.5;
    if pressure < 0.01 {
        0.0
    } else {
        pressure.min(1.0)
    }
}

fn normalized(pad: gilrs::Gamepad<'_>, hats: Option<&[f32; 4]>) -> Pad {
    // gilrs reports +Y up. The Ink and W3C standard gamepad convention is down.
    let axes = [
        pad.value(Axis::LeftStickX),
        -pad.value(Axis::LeftStickY),
        pad.value(Axis::RightStickX),
        -pad.value(Axis::RightStickY),
    ];
    let codes = [
        Button::South,
        Button::East,
        Button::West,
        Button::North,
        Button::LeftTrigger,
        Button::RightTrigger,
        Button::LeftTrigger2,
        Button::RightTrigger2,
        Button::Select,
        Button::Start,
        Button::LeftThumb,
        Button::RightThumb,
        Button::DPadUp,
        Button::DPadDown,
        Button::DPadLeft,
        Button::DPadRight,
        Button::Mode,
    ];
    let mut buttons = codes.map(|b| pad.button_data(b).map_or(0.0, |v| finite(v.value(), 0.0)));
    if let Some(hat) = hats {
        // A virtual direction can be present without a mapped button code.
        for (i, &value) in hat.iter().enumerate() {
            if pad.button_code(codes[12 + i]).is_none() {
                buttons[12 + i] = value;
            }
        }
    }
    #[cfg(target_os = "linux")]
    if pad.mapping_source() == gilrs::MappingSource::Driver
        && pad.button_code(Button::LeftTrigger2).is_none()
        && pad.button_code(Button::RightTrigger2).is_none()
        && pad.button_code(Button::South).is_some()
        && [
            Axis::LeftStickX,
            Axis::LeftStickY,
            Axis::RightStickX,
            Axis::RightStickY,
            Axis::LeftZ,
            Axis::RightZ,
        ]
        .iter()
        .all(|a| pad.axis_code(*a).is_some())
    {
        // Generic Linux dual-stick layouts can expose the two triggers as
        // ABS_Z and ABS_RZ. An explicit controller map always takes priority.
        buttons[6] = trigger(pad.axis_data(Axis::LeftZ).map(|x| x.value()));
        buttons[7] = trigger(pad.axis_data(Axis::RightZ).map(|x| x.value()));
    }
    Pad {
        axes: axes.map(|x| finite(x, -1.0)),
        buttons,
    }
}
fn diff(
    old: &BTreeMap<u32, Pad>,
    next: &BTreeMap<u32, Pad>,
    disconnected: &BTreeSet<u32>,
) -> Vec<(&'static str, Value)> {
    let mut changes = Vec::new();
    for (id, state) in next {
        let zero = Pad::default();
        // gilrs can reuse an index before the next frame. Ink clears its
        // held controls on removal, so resend even unchanged nonzero levels.
        let prior = if disconnected.contains(id) && old.contains_key(id) {
            changes.push(("Controller", json!({"id":id,"connected":false})));
            None
        } else {
            old.get(id)
        };
        let previous = prior.unwrap_or_else(|| {
            changes.push(("Controller", json!({"id":id,"connected":true})));
            &zero
        });
        for (kind, before, after) in [
            ("Axis", &previous.axes[..], &state.axes[..]),
            ("PadButton", &previous.buttons[..], &state.buttons[..]),
        ] {
            for (index, (&a, &b)) in before.iter().zip(after).enumerate() {
                if a != b && b.is_finite() {
                    changes.push((kind, json!({"id":id,"index":index,"value":b})));
                }
            }
        }
    }
    for id in old.keys() {
        if !next.contains_key(id) {
            changes.push(("Controller", json!({"id":id,"connected":false})));
        }
    }
    changes
}
fn key(key: PhysicalKey) -> String {
    match key {
        PhysicalKey::Code(KeyCode::SuperLeft) => "MetaLeft".into(),
        PhysicalKey::Code(KeyCode::SuperRight) => "MetaRight".into(),
        PhysicalKey::Code(code) => format!("{code:?}"),
        _ => "Unidentified".into(),
    }
}
#[derive(Default)]
struct DisplayScale {
    token: Option<u32>,
    reported: Option<(u32, u32)>,
}
impl DisplayScale {
    fn update(&mut self, ratio: f64) -> Option<Value> {
        let token = self.token?;
        let word = if ratio > 0.0 && ratio <= 64.0 {
            ((ratio * 65536.0).round() as u32).max(1)
        } else {
            65536
        };
        if self.reported == Some((token, word)) {
            return None;
        }
        self.reported = Some((token, word));
        Some(json!({"token":token,"result":{"Ok":[word]}}))
    }
}
pub struct Inputs {
    clock: Instant,
    scale: DisplayScale,
    pending: VecDeque<Event>,
    overflow: bool,
    locked: bool,
    focused: bool,
    position: Option<(f64, f64)>,
    mods: ModifiersState,
    pads: Option<Gilrs>,
    hats: Hats,
    previous: BTreeMap<u32, Pad>,
}
impl Inputs {
    pub fn new() -> Self {
        let mut inputs = Self {
            clock: Instant::now(),
            scale: DisplayScale::default(),
            pending: VecDeque::new(),
            overflow: false,
            locked: false,
            focused: true,
            position: None,
            mods: ModifiersState::empty(),
            pads: None,
            hats: Hats::default(),
            previous: BTreeMap::new(),
        };
        match Gilrs::new() {
            Ok(driver) => inputs.pads = Some(driver),
            Err(e) => inputs.fault("Gamepad", &e.to_string()),
        }
        inputs
    }
    pub fn emit(&mut self, kind: &str, value: Value) {
        if self.pending.len() >= 4096 {
            self.overflow = true;
            return;
        }
        self.pending.push_back(Event {
            seconds: self.clock.elapsed().as_secs_f64(),
            kind: kind.to_owned(),
            value,
        });
    }
    pub fn fault(&mut self, operation: &str, message: &str) {
        self.emit(
            "Fault",
            json!({"operation":operation,"message":message.chars().take(2048).collect::<String>()}),
        );
    }
    fn poll_pads(&mut self) {
        let mut disconnected = BTreeSet::new();
        let mut next = BTreeMap::new();
        if let Some(pads) = &mut self.pads {
            for _ in 0..4096 {
                let Some(event) = pads.next_event() else {
                    break;
                };
                let id = usize::from(event.id) as u32;
                match event.event {
                    EventType::ButtonChanged(button, value, _) => {
                        self.hats.record(id, button, value)
                    }
                    EventType::Disconnected => {
                        self.hats.remove(id);
                        if self.previous.contains_key(&id) {
                            disconnected.insert(id);
                        }
                    }
                    EventType::Connected => self.hats.remove(id),
                    _ => {}
                }
            }
            if self.focused {
                for (id, pad) in pads.gamepads().take(32) {
                    let id = usize::from(id) as u32;
                    next.insert(id, normalized(pad, self.hats.0.get(&id)));
                }
            }
        }
        for (kind, value) in diff(&self.previous, &next, &disconnected) {
            self.emit(kind, value);
        }
        self.previous = next;
    }
    pub fn packet(&mut self, sequence: u32, dt: f32) -> Input {
        self.poll_pads();
        let mut count = 0;
        let mut size = 0;
        for event in self.pending.iter() {
            let bytes = 512
                + event.value["result"]["Ok"]
                    .as_array()
                    .map_or(0, |a| a.len() * 4)
                + event.value.as_str().map_or_else(
                    || event.value["message"].as_str().map_or(0, |s| s.len() * 6),
                    |s| s.len() * 6,
                );
            if size + bytes > 2_500_000 && count != 0 {
                break;
            }
            size += bytes;
            count += 1;
        }
        let events = self.pending.drain(..count).collect();
        if std::mem::take(&mut self.overflow) {
            self.fault("Input", "Event queue overflow");
        }
        Input {
            sequence,
            dt,
            events,
        }
    }
    pub fn lock(&mut self, window: &Window, enabled: bool) -> Result<(), String> {
        window
            .set_cursor_grab(if enabled {
                CursorGrabMode::Locked
            } else {
                CursorGrabMode::None
            })
            .map_err(|e| e.to_string())?;
        self.locked = enabled;
        self.position = None;
        self.emit("PointerLocked", json!(enabled));
        Ok(())
    }
    pub fn motion(&mut self, (dx, dy): (f64, f64)) {
        if self.focused && self.locked {
            self.emit(
                "Pointer",
                json!({"position":{"None":null},"delta":{"x":dx,"y":dy}}),
            );
        }
    }
    pub fn watch_scale(&mut self, token: u32) {
        self.scale.token = Some(token);
    }
    pub fn display_scale(&mut self, window: &Window) {
        if self.scale.token.is_some() && self.pending.len() < 4096 {
            if let Some(value) = self.scale.update(window.scale_factor()) {
                self.emit("Completion", value);
            }
        }
    }
    pub fn resize(&mut self, window: &Window) {
        let logical = window.inner_size().to_logical::<u32>(window.scale_factor());
        self.emit(
            "Resize",
            json!({"width":logical.width,"height":logical.height}),
        );
    }
    pub fn window(&mut self, event: WindowEvent, win: &Window) {
        match event {
            WindowEvent::CloseRequested => self.emit("Close", Value::Null),
            WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => self.resize(win),
            WindowEvent::Focused(focused) => {
                self.focused = focused;
                self.position = None;
                if !focused {
                    self.mods = ModifiersState::empty();
                    if self.locked {
                        let _ = self.lock(win, false);
                    }
                }
                self.emit("Focus", json!(focused));
            }
            WindowEvent::Occluded(hidden) => self.emit("Visible", json!(!hidden)),
            WindowEvent::ModifiersChanged(mods) => self.mods = mods.state(),
            WindowEvent::KeyboardInput { event, .. } => {
                let down = event.state.is_pressed();
                self.emit(
                    "Key",
                    json!({"code":key(event.physical_key),"down":down,"repeat":event.repeat}),
                );
                if down
                    && !self.mods.intersects(
                        ModifiersState::CONTROL | ModifiersState::SUPER | ModifiersState::ALT,
                    )
                {
                    if let Some(text) = event
                        .text
                        .filter(|t| !t.is_empty() && !t.chars().any(char::is_control))
                    {
                        self.emit("Text", json!(text.to_string()));
                    }
                }
            }
            WindowEvent::Ime(Ime::Commit(text)) => self.emit("Text", json!(text)),
            WindowEvent::CursorMoved { position, .. } if !self.locked => {
                let p = position.to_logical::<f64>(win.scale_factor());
                let (a, b) = self.position.replace((p.x, p.y)).unwrap_or((p.x, p.y));
                self.emit(
                    "Pointer",
                    json!({"position":{"Some":{"x":p.x,"y":p.y}},"delta":{"x":p.x-a,"y":p.y-b}}),
                );
            }
            WindowEvent::CursorLeft { .. } => self.position = None,
            WindowEvent::MouseInput { state, button, .. } => {
                let button = match button {
                    MouseButton::Left => 0,
                    MouseButton::Middle => 1,
                    MouseButton::Right => 2,
                    MouseButton::Back => 3,
                    MouseButton::Forward => 4,
                    MouseButton::Other(i) => i as u32,
                };
                self.emit("Button", json!({"button":button,"down":state.is_pressed()}));
            }
            WindowEvent::MouseWheel { delta, .. } => {
                let (x, y, mode) = match delta {
                    MouseScrollDelta::LineDelta(x, y) => (x as f64, y as f64, 1),
                    MouseScrollDelta::PixelDelta(p) => {
                        let p = p.to_logical::<f64>(win.scale_factor());
                        (p.x, p.y, 0)
                    }
                };
                self.emit("Wheel", json!({"x":-x,"y":-y,"mode":mode}));
            }
            _ => {}
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn display_scale_requires_subscription_and_only_reports_changes() {
        let mut display = DisplayScale::default();
        assert_eq!(display.update(2.0), None);
        display.token = Some(87);
        assert_eq!(display.update(1.25), Some(json!({"token":87,"result":{"Ok":[81920]}})));
        assert_eq!(display.update(1.25), None);
        assert_eq!(display.update(2.0), Some(json!({"token":87,"result":{"Ok":[131072]}})));
        display.token = Some(0);
        assert_eq!(display.update(2.0), Some(json!({"token":0,"result":{"Ok":[131072]}})));
        assert_eq!(display.update(f64::NAN), Some(json!({"token":0,"result":{"Ok":[65536]}})));
        assert_eq!(display.update(-1.0), None);
    }
    #[test]
    fn hats_survive_focus_and_release_without_retaining_disconnected_devices() {
        let mut hats = Hats::default();
        hats.record(5, Button::South, 1.0);
        assert!(hats.0.is_empty());
        hats.record(5, Button::DPadUp, 1.0);
        hats.record(5, Button::DPadRight, 2.0);
        hats.record(5, Button::DPadLeft, f32::NAN);
        assert_eq!(hats.0[&5], [1., 0., 0., 1.]);
        hats.record(5, Button::DPadUp, 0.0);
        assert_eq!(hats.0[&5], [0., 0., 0., 1.]);
        hats.remove(5);
        assert!(hats.0.is_empty());
        for id in 0..45 {
            hats.record(id, Button::DPadDown, 1.0);
        }
        assert_eq!(hats.0.len(), 32);
        hats.record(0, Button::DPadDown, 0.0);
        assert_eq!(hats.0[&0], [0.; 4]);
    }
    #[test]
    fn analog_triggers_preserve_pressure_and_start_neutral() {
        for sample in [None, Some(-1.0), Some(-0.9921875), Some(f32::NAN)] {
            assert_eq!(trigger(sample), 0.);
        }
        assert_eq!(trigger(Some(0.0)), 0.5);
        assert_eq!(trigger(Some(1.0)), 1.);
        assert_eq!(trigger(Some(1.1)), 1.);
    }
    #[test]
    fn recycled_index_replays_only_the_new_pad_after_the_boundary() {
        let mut held = Pad::default();
        held.axes[0] = -0.5;
        held.buttons[0] = 1.0;
        let mut prior = held.clone();
        prior.buttons[9] = 1.0;
        let old = BTreeMap::from([(1, held.clone()), (7, prior), (8, Pad::default())]);
        let next = BTreeMap::from([(1, held.clone()), (7, held)]);
        let lost = BTreeSet::from([7, 8]);
        assert_eq!(
            diff(&old, &next, &lost),
            vec![
                ("Controller", json!({"id":7,"connected":false})),
                ("Controller", json!({"id":7,"connected":true})),
                ("Axis", json!({"id":7,"index":0,"value":-0.5})),
                ("PadButton", json!({"id":7,"index":0,"value":1.0})),
                ("Controller", json!({"id":8,"connected":false})),
            ]
        );
        assert!(diff(&next, &next, &BTreeSet::new()).is_empty());
        // A neutral replacement still needs a connection boundary.
        let idle = BTreeMap::from([(7, Pad::default())]);
        assert_eq!(
            diff(&idle, &idle, &BTreeSet::from([7])),
            vec![
                ("Controller", json!({"id":7,"connected":false})),
                ("Controller", json!({"id":7,"connected":true})),
            ]
        );
    }
    #[test]
    fn controller_events_are_ordered_and_suppress_identical_samples() {
        let mut pad = Pad::default();
        pad.axes[2] = -0.25;
        pad.buttons[0] = 1.0;
        pad.buttons[7] = 0.5;
        let current = BTreeMap::from([(1, pad)]);
        let empty = BTreeMap::new();
        let v = diff(&empty, &current, &BTreeSet::new());
        assert_eq!(
            v.iter().map(|(n, _)| *n).collect::<Vec<_>>(),
            ["Controller", "Axis", "PadButton", "PadButton"]
        );
        assert_eq!(v[3].1, json!({"id":1,"index":7,"value":0.5}));
        assert_eq!(diff(&current, &current, &BTreeSet::new()).len(), 0);
        assert_eq!(
            diff(&current, &empty, &BTreeSet::new()),
            vec![("Controller", json!({"id":1,"connected":false}))]
        );
    }
}
