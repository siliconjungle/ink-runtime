use crate::binding;
use compiled_state::{State, Wire};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Write;

const BASIC: &[&str] = &[
    "Key",
    "Pointer",
    "Button",
    "Wheel",
    "Resize",
    "Focus",
    "Text",
    "Completion",
    "Fault",
    "Close",
];
const EXTENDED: &[&str] = &[
    "Basic",
    "Visible",
    "PointerLocked",
    "Controller",
    "Axis",
    "PadButton",
    "Asset",
    "Device",
    "AudioEnded",
];
const COMMANDS: &[&str] = &[
    "Upload",
    "Title",
    "PointerLock",
    "CursorVisible",
    "Quit",
    "Play",
    "Stop",
    "Store",
    "Load",
    "Stream",
    "Prefetch",
    "Release",
    "Volume",
    "Subview",
];

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub sequence: u32,
    pub dt: f32,
    pub events: Vec<Event>,
}
#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Event {
    #[serde(default)]
    pub seconds: f64,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub value: Value,
}
fn wrap(key: &str, term: Value) -> Value {
    Value::Object(serde_json::Map::from_iter([(key.into(), term)]))
}
fn sum(names: &[&str], tag: &str, value: Value) -> Result<Value, String> {
    let index = names
        .iter()
        .position(|n| *n == tag)
        .ok_or_else(|| format!("unknown application event {tag}"))?;
    let mut payload = if tag == "Close" {
        json!({})
    } else {
        wrap("item0", value)
    };
    if index + 1 < names.len() {
        payload = wrap("Ok", payload)
    }
    for _ in 0..index {
        payload = wrap("Err", payload)
    }
    Ok(wrap("payload", payload))
}
impl Event {
    pub fn encode(&self) -> Result<Option<Value>, String> {
        if !self.seconds.is_finite() || self.seconds < 0.0 {
            return Err("invalid event timestamp".into());
        }
        let name = self.kind.as_str();
        let event = if BASIC.contains(&name) {
            let common = sum(BASIC, name, self.value.clone())?;
            if !binding::TIMED {
                return Ok(Some(common));
            }
            sum(EXTENDED, "Basic", common)?
        } else {
            if name == "Basic" || !EXTENDED.contains(&name) {
                return Err(format!("unknown application event {name}"));
            }
            if !binding::TIMED {
                return Ok(None);
            }
            sum(EXTENDED, name, self.value.clone())?
        };
        Ok(Some(Value::Object(serde_json::Map::from_iter([
            ("seconds".into(), json!(self.seconds)),
            ("event".into(), event),
        ]))))
    }
}
pub enum Command {
    Upload(String, Vec<u32>),
    Quit,
    Effect(&'static str, Value),
}
impl Command {
    fn parse(value: &Value) -> Result<Self, String> {
        let mut payload = &value["payload"];
        let mut index = 0;
        while index + 1 < COMMANDS.len() && payload.get("Err").is_some() {
            index += 1;
            payload = &payload["Err"];
        }
        if index + 1 < COMMANDS.len() {
            payload = &payload["Ok"];
        }
        let tag = COMMANDS[index];
        if tag == "Quit" {
            return Ok(Self::Quit);
        }
        let data = payload.get("item0").ok_or("invalid command payload")?;
        Ok(Self::Effect(tag, data.clone()))
    }
    pub fn json(&self) -> Value {
        match self {
            Self::Upload(name, words) => {
                json!({"type":"Upload","value":{"name":name,"words":words}})
            }
            Self::Quit => json!({"type":"Quit"}),
            Self::Effect(kind, value) => json!({"type":kind,"value":value}),
        }
    }
}

pub struct Frame {
    pub commands: Vec<Command>,
    pub present: bool,
    pub(crate) events: Vec<Value>,
    version: u64,
}
impl Frame {
    pub fn json(&self) -> Value {
        json!({"commands":self.commands.iter().map(Command::json).collect::<Vec<_>>(),"present":self.present,
        "events":self.events,"version":self.version.to_string()})
    }
}
fn event_value(e: &compiled_state::Event) -> Value {
    let mut value = e.to_json();
    value["commit"] = json!(e.commit.to_string());
    value["position"] = json!(e.position.to_string());
    value
}
pub struct Model {
    state: State,
    pending: Option<Frame>,
    closed: bool,
}
pub fn stdout_event(e: &Value) -> Result<(), String> {
    writeln!(std::io::stdout().lock(), "{e}").map_err(|e| e.to_string())
}
impl Model {
    pub fn new(snapshot: Option<&[u8]>) -> Result<Self, String> {
        let state = match snapshot {
            Some(bytes) => State::restore(bytes)?,
            None => compiled_state::initial_state()?,
        };
        Ok(Self {
            state,
            pending: None,
            closed: false,
        })
    }
    pub fn version(&self) -> u64 {
        self.state.version()
    }
    pub fn checkpoint(&self) -> Result<Vec<u8>, String> {
        self.state.checkpoint()
    }
    fn deliver(
        &mut self,
        accept: &mut impl FnMut(&Value) -> Result<(), String>,
    ) -> Result<(), String> {
        // Acknowledge only the accepted prefix, in a single compaction.
        let mut cursor = None;
        let mut result = Ok(());
        for event in self.state.outbox() {
            if let Err(error) = accept(&event_value(event)) {
                result = Err(error);
                break;
            }
            cursor = Some((event.commit, event.position));
        }
        if let Some((commit, position)) = cursor {
            self.state.acknowledge_through(commit, position);
        }
        result
    }
    pub fn retry(
        &mut self,
        mut accept: impl FnMut(&Value) -> Result<(), String>,
    ) -> Result<Option<Frame>, String> {
        self.deliver(&mut accept)?;
        let pending = self.pending.take();
        if pending
            .as_ref()
            .is_some_and(|frame| matches!(frame.commands.last(), Some(Command::Quit)))
        {
            self.closed = true;
        }
        Ok(pending)
    }
    pub fn step(
        &mut self,
        input: &Input,
        mut accept: impl FnMut(&Value) -> Result<(), String>,
    ) -> Result<Frame, String> {
        if self.closed {
            return Err("application has quit".into());
        }
        if self.pending.is_some() {
            return Err("retry pending application effects first".into());
        }
        self.deliver(&mut accept)?;
        if input.events.len() > 4096 || !input.dt.is_finite() || input.dt < 0.0 {
            return Err("invalid application input".into());
        }
        let events = input
            .events
            .iter()
            .filter_map(|e| e.encode().transpose())
            .collect::<Result<Vec<_>, _>>()?;
        let reply = binding::invoke(&mut self.state, input.sequence, input.dt, &events)?;
        if !reply.committed {
            return Err("application step did not commit".into());
        }
        let mut present = reply.result.l_present;
        let mut commands = Vec::with_capacity(reply.result.l_commands.len());
        for command in reply.result.l_commands {
            if let Ok(item) = command.l_payload {
                let upload = item.l_item0;
                commands.push(Command::Upload(upload.l_name, upload.l_words));
            } else {
                let action = Command::parse(&command.to_json())?;
                let quit = matches!(action, Command::Quit);
                commands.push(action);
                if quit {
                    present = false;
                    break;
                }
            }
        }
        self.pending = Some(Frame {
            commands,
            present,
            version: reply.version,
            events: reply.events.iter().map(event_value).collect(),
        });
        self.retry(accept)?
            .ok_or("missing committed receipt".into())
    }
}
