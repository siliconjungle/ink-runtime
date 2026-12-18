use crate::model::{Event, Input};
#[cfg(feature = "application-proof")]
#[path = "controller_check.rs"]
pub mod check;
use gilrs::{Axis, Button, Gilrs};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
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
fn normalized(pad: gilrs::Gamepad<'_>) -> Pad {
    // gilrs reports +Y up. The Ink and W3C standard gamepad convention is down.
    let axes = [
        pad.value(Axis::LeftStickX),
        -pad.value(Axis::LeftStickY),
        pad.value(Axis::RightStickX),
        -pad.value(Axis::RightStickY),
    ];
    let buttons = [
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
    ]
    .map(|b| {
        pad.button_data(b)
            .map_or(0.0, |v| v.value().clamp(0.0, 1.0))
    });
    Pad {
        axes: axes.map(|x| x.clamp(-1.0, 1.0)),
        buttons,
    }
}
fn diff(old: &BTreeMap<u32, Pad>, next: &BTreeMap<u32, Pad>) -> Vec<(&'static str, Value)> {
    let mut changes = Vec::new();
    for (id, state) in next {
        let zero = Pad::default();
        let previous = old.get(id).unwrap_or_else(|| {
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
pub struct Inputs {
    clock: Instant,
    pending: VecDeque<Event>,
    overflow: bool,
    locked: bool,
    focused: bool,
    position: Option<(f64, f64)>,
    mods: ModifiersState,
    pads: Option<Gilrs>,
    previous: BTreeMap<u32, Pad>,
}
impl Inputs {
    pub fn new() -> Self {
        let mut inputs = Self {
            clock: Instant::now(),
            pending: VecDeque::new(),
            overflow: false,
            locked: false,
            focused: true,
            position: None,
            mods: ModifiersState::empty(),
            pads: None,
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
        let mut next = BTreeMap::new();
        if let Some(pads) = &mut self.pads {
            for _ in 0..4096 {
                if pads.next_event().is_none() {
                    break;
                }
            }
            if self.focused {
                for (id, pad) in pads.gamepads().take(32) {
                    next.insert(usize::from(id) as u32, normalized(pad));
                }
            }
        }
        for (kind, value) in diff(&self.previous, &next) {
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
    fn controller_events_are_ordered_and_suppress_identical_samples() {
        let mut pad = Pad::default();
        pad.axes[2] = -0.25;
        pad.buttons[0] = 1.0;
        pad.buttons[7] = 0.5;
        let current = BTreeMap::from([(1, pad)]);
        let empty = BTreeMap::new();
        let v = diff(&empty, &current);
        assert_eq!(
            v.iter().map(|(n, _)| *n).collect::<Vec<_>>(),
            ["Controller", "Axis", "PadButton", "PadButton"]
        );
        assert_eq!(v[3].1, json!({"id":1,"index":7,"value":0.5}));
        assert_eq!(diff(&current, &current).len(), 0);
        assert_eq!(
            diff(&current, &empty),
            vec![("Controller", json!({"id":1,"connected":false}))]
        );
    }
}
