//! Opt-in device exercise. Report counts, never device identities or input values.
use super::*;
use std::time::Duration;

// Require an actual neutral -> actuation -> neutral transition. The
// connecting sample and focus-cycle replay alone cannot satisfy the check.
#[derive(Default, Clone, Copy)]
struct Movement(u8);
impl Movement {
    fn read(&mut self, v: f32) {
        match (self.0, v.abs()) {
            (0, x) if x <= 0.2 => self.0 = 1,
            (1, x) if x >= 0.65 => self.0 = 2,
            (2, x) if x <= 0.2 => self.0 = 3,
            _ => {}
        }
    }
}

#[test]
fn requires_a_full_cycle() {
    let mut axis = Movement::default();
    for v in [1.0, 0.1, 0.55, -0.85, -0.7] {
        axis.read(v);
        assert_ne!(axis.0, 3);
    }
    axis.read(0.01);
    assert_eq!(axis.0, 3);
}

// An opt-in lab pattern checks the public indices, signs, analog triggers
// and release events across the OS driver. It never logs device samples.
fn pattern() -> Vec<(&'static str, u64, f64)> {
    let mut steps = Vec::new();
    for i in 0..4 {
        steps.extend([1.0, 0.0, -1.0, 0.0].map(|v| ("Axis", i, v)));
    }
    for i in 0..17 {
        if i == 6 || i == 7 {
            steps.push(("PadButton", i, 0.5));
        }
        steps.extend([1.0, 0.0].map(|v| ("PadButton", i, v)));
    }
    steps
}

#[test]
fn lab_pattern_covers_each_standard_index() {
    let steps = pattern();
    assert_eq!(steps.len(), 52);
    assert_eq!(steps[16], ("PadButton", 0, 1.));
    assert_eq!(steps[28], ("PadButton", 6, 0.5));
    assert_eq!(steps[51], ("PadButton", 16, 0.));
}

pub fn run(ms: u64, require_motion: bool, fixture: bool) -> Result<(), String> {
    if !(250..=120_000).contains(&ms) {
        return Err("expected 250 to 120000 milliseconds".into());
    }
    if !crate::binding::TIMED {
        return Err("controller check needs a timed input model".into());
    }
    let mut inputs = Inputs::new();
    if inputs.pads.is_none() {
        return Err("controller backend unavailable".into());
    }
    let mut model = crate::model::Model::new(None)?;
    let started = Instant::now();
    let (mut sequence, mut connected, mut axes, mut buttons, mut last) = (0, 0, 0, 0, 0.0);
    let mut samples = 0;
    let expected = if fixture { pattern() } else { vec![] };
    let mut matched = 0;
    let mut movements: BTreeMap<u32, ([Movement; 4], [Movement; 17])> = BTreeMap::new();
    while started.elapsed() < Duration::from_millis(ms) {
        let packet = inputs.packet(sequence, 0.008);
        for e in &packet.events {
            if e.seconds < last || !e.seconds.is_finite() {
                return Err("controller timestamp regression".into());
            }
            last = e.seconds;
            if fixture && matches!(e.kind.as_str(), "Axis" | "PadButton") {
                let index = e.value["index"].as_u64().ok_or("missing control index")?;
                let level = e.value["value"]
                    .as_f64()
                    .ok_or("missing control pressure")?;
                if !expected.get(matched).is_some_and(|&(name, i, value)| {
                    e.kind == name && i == index && (value - level).abs() <= 0.03
                }) {
                    return Err(format!(
                        "virtual controller pattern mismatch at step {}",
                        matched + 1
                    ));
                }
                matched += 1;
            }
            match e.kind.as_str() {
                "Controller" if e.value["connected"] == true => connected += 1,
                "Axis" => axes += 1,
                "PadButton" => buttons += 1,
                "Fault" => return Err("controller input fault".into()),
                _ => {}
            }
        }
        movements.retain(|k, _| inputs.previous.contains_key(k));
        for (id, state) in &inputs.previous {
            if !state.axes.iter().all(|x| (-1.0..=1.0).contains(x))
                || !state.buttons.iter().all(|x| (0.0..=1.0).contains(x))
            {
                return Err("invalid normalized gamepad sample".into());
            }
            let (axes, buttons) = movements.entry(*id).or_default();
            for (s, v) in axes.iter_mut().zip(state.axes) {
                s.read(v);
            }
            for (s, v) in buttons.iter_mut().zip(state.buttons) {
                s.read(v);
            }
            samples += 1;
        }
        if !packet.events.is_empty() {
            // Exercise the generated wire decoder and checked application step.
            // Nothing emitted by the application reaches a live host.
            model.step(&packet, |_| Ok(()))?;
            sequence += 1;
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    let (mut mapped, mut cycles, mut axis_cycles, mut button_cycles) = (0, 0, 0, 0);
    let drivers = inputs
        .pads
        .as_ref()
        .ok_or("controller backend unavailable")?;
    for (id, gamepad) in drivers.gamepads().take(32) {
        if gamepad.is_connected()
            && gamepad.button_code(Button::South).is_some()
            && gamepad.axis_code(Axis::LeftStickX).is_some()
            && gamepad.axis_code(Axis::LeftStickY).is_some()
        {
            mapped += 1;
            if let Some((axes, buttons)) = movements.get(&(usize::from(id) as u32)) {
                let act = axes.iter().filter(|s| s.0 == 3).count();
                let press = buttons.iter().filter(|s| s.0 == 3).count();
                if act > 0 && press > 0 {
                    cycles += 1;
                }
                axis_cycles += act;
                button_cycles += press;
            }
        }
    }
    if samples == 0 || mapped == 0 || connected == 0 {
        return Err("no connected gamepad with a mapped stick and primary button".into());
    }
    if fixture
        && (matched != expected.len()
            || connected != 1
            || mapped != 1
            || axis_cycles != 4
            || button_cycles != 17)
    {
        return Err(format!(
            "incomplete virtual controller pattern, matched {matched} steps"
        ));
    }
    let before = inputs.previous.len();
    if before == 0 {
        return Err("gamepad disconnected during sampling".into());
    }
    // Simulate focus only. This is distinct from a physical hot unplug.
    for focus in [false, true] {
        inputs.focused = focus;
        let packet = inputs.packet(sequence, 0.008);
        let changes = packet
            .events
            .iter()
            .filter(|e| e.kind == "Controller" && e.value["connected"] == focus)
            .count();
        if changes != before {
            return Err("gamepad focus transition mismatch".into());
        }
        model.step(&packet, |_| Ok(()))?;
        sequence += 1;
    }
    println!(
        "{}",
        json!({"format":"ink-controller-check-v1","elapsed_ms":started.elapsed().as_millis(),
        "connected":connected,"mapped":mapped,"samples":samples,"axis_changes":axes,"button_changes":buttons,
        "focus_cycle":true,"input_steps":sequence,"axis_cycles":axis_cycles,"button_cycles":button_cycles,
        "motion_required":require_motion,"controllers_with_both":cycles,"fixture_steps":matched})
    );
    if require_motion && cycles == 0 {
        return Err("expected a full stick and button cycle on the same controller".into());
    }
    Ok(())
}
