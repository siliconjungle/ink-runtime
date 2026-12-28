//! Present and replay share pipelines, retained upload prefixes and device recovery.
use crate::{
    assets, manifest,
    render::{RenderBindings, RenderFrame},
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use wgpu::{BufferUsages, TextureFormat};
use winit::window::Window;

fn dimensions() -> [u32; 2] {
    let size = &manifest()["render_size"];
    [
        size["width"].as_u64().unwrap() as u32,
        size["height"].as_u64().unwrap() as u32,
    ]
}

// Only a lost device, lost surface or timed-out fence warrants a second
// submission. Invalid commands, package errors and allocation failures stay fatal.
#[derive(Debug)]
pub(crate) enum DrawError {
    Interrupted(String),
    Fatal(String),
}
impl From<String> for DrawError {
    fn from(error: String) -> Self {
        Self::Fatal(error)
    }
}
impl From<DrawError> for String {
    fn from(error: DrawError) -> Self {
        match error {
            DrawError::Interrupted(message) | DrawError::Fatal(message) => message,
        }
    }
}

fn drawable(
    mut next: impl FnMut(bool) -> wgpu::CurrentSurfaceTexture,
) -> Result<Option<wgpu::SurfaceTexture>, DrawError> {
    use wgpu::CurrentSurfaceTexture::*;
    let mut image = next(false);
    // One local retry keeps a transient resize or timeout from swallowing
    // a single-shot Present. A hidden window should never force a rebuild.
    image = match image {
        Outdated => next(true),
        Timeout => next(false),
        other => other,
    };
    match image {
        Success(t) | Suboptimal(t) => Ok(Some(t)),
        Occluded => Ok(None),
        Outdated | Timeout | Lost => Err(DrawError::Interrupted("application surface unavailable".into())),
        Validation => Err(DrawError::Fatal("application surface validation failed".into())),
    }
}

// Requests use the same envelope as application configuration. The
// selected render graph also checks scaled targets against device limits.
fn resolution(value: &Value) -> Result<Option<[u32; 2]>, String> {
    if value["protocol"] != "ink.resolution.v1" {
        return Ok(None);
    }
    let read = |key: &str| {
        value[key]
            .as_u64()
            .filter(|n| (1..=16384).contains(n))
            .map(|n| n as u32)
            .ok_or("invalid render dimension")
    };
    let size = [read("width")?, read("height")?];
    if size[0] * size[1] > 33_554_432 {
        return Err("render resolution exceeds budget".into());
    }
    Ok(Some(size))
}

struct Display {
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    blit: wgpu::util::TextureBlitter,
    visible: bool,
}
impl Display {
    fn resize(&mut self, device: &wgpu::Device, width: u32, height: u32) {
        self.visible = width != 0 && height != 0;
        if !self.visible {
            return;
        }
        let limit = device.limits().max_texture_dimension_2d;
        self.config.width = width.min(limit);
        self.config.height = height.min(limit);
        self.surface.configure(device, &self.config);
    }
    fn acquire(&mut self, device: &wgpu::Device) -> Result<Option<wgpu::SurfaceTexture>, DrawError> {
        if !self.visible {
            return Ok(None);
        }
        drawable(|reconfigure| {
            if reconfigure {
                self.surface.configure(device, &self.config);
            }
            self.surface.get_current_texture()
        })
    }
}
#[cfg(feature = "application-proof")]
#[path = "gpu_check.rs"]
pub mod check;
#[derive(Clone, Copy)]
struct Region {
    origin: wgpu::Origin3d,
    extent: wgpu::Extent3d,
}
fn checked_regions(value: &Value, [width, height]: [u32; 2]) -> Result<Vec<Region>, String> {
    let regions = value
        .as_array()
        .filter(|r| (1..=16).contains(&r.len()))
        .ok_or("subview requires 1 to 16 regions")?;
    regions
        .iter()
        .map(|r| {
            let read = |name: &str| {
                r[name]
                    .as_u64()
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or("invalid subview coordinate")
            };
            let (x, y, w, h) = (read("x")?, read("y")?, read("width")?, read("height")?);
            if w == 0 || h == 0 || x >= width || y >= height || w > width - x || h > height - y {
                return Err("subview outside render surface".into());
            }
            Ok(Region {
                origin: wgpu::Origin3d { x, y, z: 0 },
                extent: wgpu::Extent3d {
                    width: w,
                    height: h,
                    depth_or_array_layers: 1,
                },
            })
        })
        .collect()
}
impl Region {
    // Round endpoints, not widths. Adjacent views share one boundary.
    fn physical(self, [w, h]: [u32; 2], [pw, ph]: [u32; 2]) -> Self {
        let x = |v: u32| (v * pw + w / 2) / w;
        let y = |v: u32| (v * ph + h / 2) / h;
        let (left, top) = (self.origin.x, self.origin.y);
        Self {
            origin: wgpu::Origin3d {
                x: x(left),
                y: y(top),
                z: 0,
            },
            extent: wgpu::Extent3d {
                width: x(left + self.extent.width) - x(left),
                height: y(top + self.extent.height) - y(top),
                depth_or_array_layers: 1,
            },
        }
    }
}
#[test]
fn physical_resolution_preserves_shared_edges_and_checks_bounds() {
    let mut msg = json!({"protocol":"ink.resolution.v1","width":7,"height":3});
    let size = resolution(&msg).unwrap().unwrap();
    let parts = checked_regions(&json!([
        {"x":0,"y":0,"width":4,"height":4},
        {"x":4,"y":0,"width":4,"height":4}
    ]), [8, 4]).unwrap();
    let left = parts[0].physical([8, 4], size);
    let right = parts[1].physical([8, 4], size);
    assert_eq!(left.extent.width, 4);
    assert_eq!(right.origin.x, left.extent.width);
    assert_eq!((right.extent.width, right.extent.height), (3, 3));
    for width in [json!(0), json!(1.5), json!(16385), json!("7")] {
        msg["width"] = width;
        assert!(resolution(&msg).is_err());
    }
    msg["width"] = json!(16384);
    msg["height"] = json!(2049);
    assert!(resolution(&msg).is_err());
    assert_eq!(resolution(&json!({"protocol":"other"})).unwrap(), None);
}

struct Subview {
    regions: Vec<Region>,
    updates: assets::Words,
}
#[test]
fn subview_regions_have_a_checked_render_extent() {
    let full = json!({"x": 0, "y": 0, "width": 8, "height": 4});
    let right = json!({"x": 4, "y": 0, "width": 4, "height": 4});
    let regions = checked_regions(&json!([full, right]), [8, 4]).unwrap();
    assert_eq!(regions[1].origin.x, 4);
    assert_eq!(regions[1].extent.width, 4);
    for (name, bad) in [("width", 0u32), ("height", 5), ("x", 1), ("y", u32::MAX)] {
        let mut changed = full.clone();
        changed[name] = json!(bad);
        assert!(checked_regions(&json!([changed]), [8, 4]).is_err());
    }
    assert!(checked_regions(&json!([]), [8, 4]).is_err());
    assert!(checked_regions(&json!(vec![full; 17]), [8, 4]).is_err());
}

struct Graphics {
    frame: RenderFrame,
    bindings: RenderBindings,
    buffers: BTreeMap<String, wgpu::Buffer>,
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    subview: Option<(wgpu::Texture, wgpu::TextureView)>,
    display: Option<Display>,
    submissions: VecDeque<wgpu::SubmissionIndex>,
    lost: Arc<AtomicBool>,
    failed: Arc<AtomicBool>,
    device: wgpu::Device,
    queue: wgpu::Queue,
    _instance: wgpu::Instance,
}

// Upload blocks and the final verified asset length are word-aligned. Keep
// every row a future header-only write may expose, including when n starts
// at zero. Never mirror the large immutable index stream on the CPU.
fn retain_packet_block(retained: &mut Vec<u32>, bytes: &[u8], limit: usize) {
    debug_assert_eq!(bytes.len() % 4, 0);
    let remaining = limit.saturating_sub(retained.len());
    retained.extend(
        bytes
            .chunks_exact(4)
            .take(remaining)
            .map(|word| u32::from_le_bytes(word.try_into().unwrap())),
    );
}

impl Graphics {
    fn new(
        window: Option<&Arc<Window>>,
        words: &mut assets::Words,
        [width, height]: [u32; 2],
    ) -> Result<Self, String> {
        let instance =
            wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let surface = window
            .map(|win| instance.create_surface(win.clone()))
            .transpose()
            .map_err(|e| e.to_string())?;
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            compatible_surface: surface.as_ref(),
            ..Default::default()
        }))
        .map_err(|e| format!("graphics adapter: {e}"))?;
        let mut descriptor = wgpu::DeviceDescriptor::default();
        RenderFrame::configure_storage(
            [width, height],
            &mut descriptor.required_limits,
            &adapter.limits(),
        )?;
        let (device, queue) =
            pollster::block_on(adapter.request_device(&descriptor)).map_err(|e| e.to_string())?;
        let lost = Arc::new(AtomicBool::new(false));
        let signal = lost.clone();
        device.set_device_lost_callback(move |_, _| signal.store(true, Ordering::Release));
        let failed = Arc::new(AtomicBool::new(false));
        let signal = failed.clone();
        device.on_uncaptured_error(Arc::new(move |e| {
            eprintln!("Ink graphics error: {e}");
            signal.store(true, Ordering::Release);
        }));
        let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let allocation = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let frame = RenderFrame::new(&device, TextureFormat::Rgba8Unorm, [width, height], &[])?;
        let mut buffers = BTreeMap::new();
        let mut scratch = vec![0; assets::UPLOAD_BYTES];
        for (name, role) in assets::buffers()? {
            let prefix = words.entry(name.to_owned()).or_default();
            let capture = role.packets && prefix.is_empty();
            let mut packets = Vec::new();
            let source = assets::WordBuffer::open(name)?;
            let mut usage = BufferUsages::STORAGE
                | BufferUsages::UNIFORM
                | BufferUsages::COPY_SRC
                | BufferUsages::COPY_DST;
            if role.index16 {
                usage |= BufferUsages::INDEX;
            }
            let buffer = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(name),
                size: source.len as u64,
                mapped_at_creation: true,
                usage,
            });
            // Mapped GPU memory is write-only. Hash the same bytes sent to
            // the buffer and bind it only after the complete file verifies.
            let first = {
                let mut view = buffer.get_mapped_range_mut(..).map_err(|e| e.to_string())?;
                source.initialize(&mut scratch, |start, bytes| {
                    if capture {
                        retain_packet_block(&mut packets, bytes, RenderFrame::MAX_INDEXED16_WORDS);
                    }
                    view.slice(start..start + bytes.len())
                        .copy_from_slice(bytes);
                })
            };
            buffer.unmap();
            let first = first?;
            if capture {
                *prefix = packets;
            } else if prefix.is_empty() {
                // Other immutable tails live in the verified package.
                prefix.push(first);
            } else {
                // On recovery this includes any uploads still pending at loss.
                queue.write_buffer(&buffer, 0, &encode(prefix));
            }
            buffers.insert(name.to_owned(), buffer);
        }
        let (bindings, texture, view) = Self::targets(&device, &buffers, &frame, [width, height])?;
        let display = if let (Some(surface), Some(win)) = (surface, window) {
            let size = win.inner_size();
            let mut config = surface
                .get_default_config(&adapter, size.width.max(1), size.height.max(1))
                .ok_or("unsupported display")?;
            let caps = surface.get_capabilities(&adapter);
            config.format = caps
                .formats
                .into_iter()
                .find(|f| matches!(f, TextureFormat::Rgba8Unorm | TextureFormat::Bgra8Unorm))
                .ok_or("display lacks an unorm format")?;
            config.present_mode = wgpu::PresentMode::AutoVsync;
            let blit = wgpu::util::TextureBlitterBuilder::new(&device, config.format)
                .sample_type(wgpu::FilterMode::Nearest)
                .build();
            let mut output = Display {
                surface,
                config,
                blit,
                visible: true,
            };
            output.resize(&device, size.width, size.height);
            Some(output)
        } else {
            None
        };
        let oom = pollster::block_on(allocation.pop());
        let invalid = pollster::block_on(validation.pop());
        if let Some(e) = oom.or(invalid) {
            return Err(format!("application pipeline: {e}"));
        }
        Ok(Self {
            frame,
            bindings,
            buffers,
            texture,
            view,
            subview: None,
            display,
            submissions: VecDeque::new(),
            lost,
            failed,
            device,
            queue,
            _instance: instance,
        })
    }
    fn targets(
        device: &wgpu::Device,
        buffers: &BTreeMap<String, wgpu::Buffer>,
        frame: &RenderFrame,
        [width, height]: [u32; 2],
    ) -> Result<(RenderBindings, wgpu::Texture, wgpu::TextureView), String> {
        let refs = buffers
            .iter()
            .map(|(name, b)| (name.as_str(), b))
            .collect::<Vec<_>>();
        let mut bindings = frame.bind(device, &refs)?;
        bindings.track_writes();
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("Ink rendered frame"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let view = texture.create_view(&Default::default());
        Ok((bindings, texture, view))
    }
    fn size(&self) -> [u32; 2] {
        [self.texture.width(), self.texture.height()]
    }
    fn retarget(&mut self, size: [u32; 2]) -> Result<(), String> {
        if self.size() == size {
            return Ok(());
        }
        self.finish()?;
        let validation = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let allocation = self.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let next = RenderFrame::new(&self.device, TextureFormat::Rgba8Unorm, size, &[])
            .and_then(|frame| {
                let targets = Self::targets(&self.device, &self.buffers, &frame, size)?;
                Ok((frame, targets))
            });
        let oom = pollster::block_on(allocation.pop());
        let invalid = pollster::block_on(validation.pop());
        if let Some(e) = oom.or(invalid) {
            return Err(format!("application resolution: {e}"));
        }
        let (frame, (bindings, texture, view)) = next?;
        self.frame = frame;
        self.bindings = bindings;
        self.texture = texture;
        self.view = view;
        self.subview = None;
        Ok(())
    }
    fn check(&self) -> Result<(), DrawError> {
        if self.failed.load(Ordering::Acquire) {
            Err(DrawError::Fatal("uncaptured graphics error".into()))
        } else if self.lost.load(Ordering::Acquire) {
            Err(DrawError::Interrupted("graphics device lost".into()))
        } else {
            Ok(())
        }
    }
    fn wait(&self, submission_index: Option<wgpu::SubmissionIndex>) -> Result<(), DrawError> {
        self.device
            .poll(wgpu::PollType::Wait {
                submission_index,
                timeout: Some(Duration::from_secs(10)),
            })
            .map_err(|e| match e {
                wgpu::PollError::Timeout => DrawError::Interrupted(e.to_string()),
                _ => DrawError::Fatal(e.to_string()),
            })?;
        self.check()
    }
    fn finish(&mut self) -> Result<(), DrawError> {
        self.wait(None)?;
        self.submissions.clear();
        Ok(())
    }
    fn draw(
        &mut self,
        words: &assets::Words,
        dirty: &BTreeMap<String, usize>,
        present: bool,
        regions: &[Region],
        last: bool,
    ) -> Result<(), DrawError> {
        self.check()?;
        if self.submissions.len() >= 2 {
            let previous = self.submissions.pop_front();
            self.wait(previous)?;
        }
        for (name, &end) in dirty {
            self.bindings.invalidate(name);
            self.queue
                .write_buffer(&self.buffers[name], 0, &encode(&words[name][..end]));
        }
        if !present {
            if !dirty.is_empty() {
                self.queue.submit([]);
            }
            return self.finish();
        }
        let mut encoder = self.device.create_command_encoder(&Default::default());
        if regions.is_empty() {
            self.frame
                .draw_with_inputs(&mut encoder, &self.view, &self.bindings, words)?;
        } else {
            let (scratch, view) = self.subview.get_or_insert_with(|| {
                let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("Ink subview"),
                    size: self.texture.size(),
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: self.texture.format(),
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                    view_formats: &[],
                });
                let view = texture.create_view(&Default::default());
                (texture, view)
            });
            self.frame
                .draw_with_inputs(&mut encoder, view, &self.bindings, words)?;
            let physical = [self.texture.width(), self.texture.height()];
            let logical = dimensions();
            for region in regions {
                let region = region.physical(logical, physical);
                if region.extent.width == 0 || region.extent.height == 0 {
                    continue;
                }
                let mut src = scratch.as_image_copy();
                let mut dst = self.texture.as_image_copy();
                src.origin = region.origin;
                dst.origin = region.origin;
                encoder.copy_texture_to_texture(src, dst, region.extent);
            }
        }
        let mut drawable = None;
        if let Some(screen) = self.display.as_mut().filter(|_| last) {
            drawable = screen.acquire(&self.device)?;
            if let Some(dst) = &drawable {
                screen.blit.copy(
                    &self.device,
                    &mut encoder,
                    &self.view,
                    &dst.texture.create_view(&Default::default()),
                );
            }
        }
        self.submissions
            .push_back(self.queue.submit([encoder.finish()]));
        if let Some(t) = drawable {
            self.queue.present(t);
        }
        self.check()
    }
    fn pixels(&mut self) -> Result<Vec<u8>, String> {
        let [width, height] = self.size();
        let pitch = (width * 4).div_ceil(256) * 256;
        let buf = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Ink frame readback"),
            size: u64::from(pitch) * u64::from(height),
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let mut encoder = self.device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            self.texture.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &buf,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(pitch),
                    rows_per_image: Some(height),
                },
            },
            self.texture.size(),
        );
        let serial = self.queue.submit([encoder.finish()]);
        let (tx, rx) = std::sync::mpsc::channel();
        buf.map_async(wgpu::MapMode::Read, .., move |r| {
            let _ = tx.send(r);
        });
        self.wait(Some(serial))?;
        self.submissions.clear();
        rx.recv_timeout(Duration::from_secs(10))
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        let mapped = buf
            .slice(..)
            .get_mapped_range()
            .map_err(|e| e.to_string())?;
        let mut result = Vec::with_capacity((width * height * 4) as usize);
        for row in mapped.chunks_exact(pitch as usize) {
            result.extend_from_slice(&row[..width as usize * 4]);
        }
        drop(mapped);
        buf.unmap();
        Ok(result)
    }
}
#[test]
fn presentation_retries_transient_surfaces_but_preserves_fatal_errors() {
    use wgpu::CurrentSurfaceTexture::*;
    let mut calls = Vec::new();
    let outcome = drawable(|configure| {
        calls.push(configure);
        if configure { Occluded } else { Outdated }
    });
    assert!(matches!(outcome, Ok(None)));
    assert_eq!(calls, [false, true]);
    let mut waits = 0;
    assert!(matches!(
        drawable(|_| {
            waits += 1;
            Timeout
        }),
        Err(DrawError::Interrupted(_))
    ));
    assert_eq!(waits, 2);
    assert!(matches!(drawable(|_| Lost), Err(DrawError::Interrupted(_))));
    assert!(matches!(drawable(|_| Validation), Err(DrawError::Fatal(_))));
    assert!(matches!(DrawError::from("invalid packet".to_string()), DrawError::Fatal(_)));
}

fn encode(words: &[u32]) -> Vec<u8> {
    words.iter().flat_map(|w| w.to_le_bytes()).collect()
}

// Upload commands replace a prefix, leaving all subsequent words untouched.
// Multiple commands in one frame may shrink that prefix again. Keep the
// largest extent until a successful submit or a full device reconstruction.
fn stage_prefix(
    target: &mut Vec<u32>,
    capacity: u64,
    dirty: &mut BTreeMap<String, usize>,
    name: &str,
    values: &[u32],
) -> Result<(), String> {
    if values.len() as u64 > capacity {
        return Err("upload exceeds declared buffer".into());
    }
    if target.get(..values.len()) != Some(values) {
        if values.len() > target.len() {
            target.resize(values.len(), 0);
        }
        target[..values.len()].copy_from_slice(values);
        let end = dirty.entry(name.to_owned()).or_default();
        *end = (*end).max(values.len());
    }
    Ok(())
}

#[test]
fn packet_prefix_survives_header_only_and_partial_uploads() {
    let mut words = Vec::new();
    // A packaged no-op still needs the rows that can become active later.
    let asset = encode(&[0, 3, 1, 1, 65536, 0, 6, 2, 4, 131072, 0, 12345]);
    for bytes in asset.chunks(16) {
        retain_packet_block(&mut words, bytes, 11);
    }
    let mut dirty = BTreeMap::new();
    stage_prefix(&mut words, 12, &mut dirty, "rows", &[1, 3, 5]).unwrap();
    stage_prefix(&mut words, 12, &mut dirty, "rows", &[2]).unwrap();
    assert_eq!(words, [2, 3, 5, 1, 65536, 0, 6, 2, 4, 131072, 0]);
    assert_eq!(dirty["rows"], 3);
    let recovery = encode(&words);
    assert_eq!(recovery[12..], asset[12..44]);
}

#[test]
fn stage_prefix_preserves_unwritten_words_and_pending_writes() {
    let mut words = vec![1];
    let mut dirty = BTreeMap::new();
    stage_prefix(&mut words, 6, &mut dirty, "a", &[]).unwrap();
    stage_prefix(&mut words, 6, &mut dirty, "a", &[1]).unwrap();
    assert!(dirty.is_empty());
    stage_prefix(&mut words, 6, &mut dirty, "a", &[10, 20, 30, 40]).unwrap();
    stage_prefix(&mut words, 6, &mut dirty, "a", &[11]).unwrap();
    stage_prefix(&mut words, 6, &mut dirty, "a", &[11, 20, 30, 40]).unwrap();
    assert!(stage_prefix(&mut words, 6, &mut dirty, "a", &[0; 7]).is_err());
    assert_eq!(words, [11, 20, 30, 40]);
    assert_eq!(dirty["a"], 4);
    dirty.clear();
    stage_prefix(&mut words, 6, &mut dirty, "a", &[0]).unwrap();
    assert_eq!(dirty["a"], 1);
    stage_prefix(&mut words, 6, &mut dirty, "a", &[0, 2, 3]).unwrap();
    assert_eq!(dirty["a"], 3);
    // A zero beyond the previous extent may replace a nonzero package word.
    stage_prefix(&mut words, 6, &mut dirty, "a", &[0, 2, 3, 40, 0]).unwrap();
    assert_eq!(dirty["a"], 5);
}

pub struct Renderer {
    host: Graphics,
    window: Option<Arc<Window>>,
    words: assets::Words,
    dirty: BTreeMap<String, usize>,
    requested: Option<[u32; 2]>,
    views: Vec<Subview>,
    view_words: usize,
    draws: Vec<(u64, u64, Option<&'static str>)>,
}
impl Renderer {
    pub fn new(window: Option<Arc<Window>>) -> Result<Self, String> {
        let mut words = assets::Words::new();
        let host = Graphics::new(window.as_ref(), &mut words, dimensions())?;
        let frame = &manifest()["frame"];
        let mut draws = vec![];
        for f in std::iter::once(frame).chain(frame.get("fallback")) {
            for p in f["passes"].as_array().unwrap() {
                let d = &p["draw"];
                // The renderer validates the full packet against the actual
                // index allocation for each view before recording its frame.
                if d["index16"].is_string() {
                    continue;
                }
                draws.push((
                    d["vertices"].as_u64().unwrap(),
                    d["instances"].as_u64().unwrap(),
                    d["packed_count"].as_str(),
                ));
            }
        }
        Ok(Self {
            host,
            window,
            words,
            dirty: BTreeMap::new(),
            requested: None,
            views: Vec::new(),
            view_words: 0,
            draws,
        })
    }
    pub fn requests(&mut self, events: &[Value], present: bool) -> Result<(), String> {
        for event in events {
            if let Some(size) = resolution(&event["value"])? {
                self.requested = Some(size);
            }
        }
        if present {
            if let Some(size) = self.requested.take() {
                self.host.retarget(size)?;
            }
        }
        Ok(())
    }
    pub fn info(&self) -> Value {
        let adapter = self.host.device.adapter_info();
        json!({"name":adapter.name,"backend":format!("{:?}",adapter.backend),"device_type":format!("{:?}",adapter.device_type)})
    }
    pub fn resize(&mut self, width: u32, height: u32) {
        if let Some(display) = &mut self.host.display {
            display.resize(&self.host.device, width, height);
        }
    }
    pub fn upload(&mut self, name: &str, values: &[u32]) -> Result<(), String> {
        let target = self
            .words
            .get_mut(name)
            .ok_or_else(|| format!("unknown buffer {name}"))?;
        if let Some(view) = self.views.last_mut() {
            if values.len() as u64 > self.host.buffers[name].size() / 4 {
                return Err("upload exceeds declared buffer".into());
            }
            if values.len() > 16_777_216 - self.view_words {
                return Err("subview upload budget exceeded".into());
            }
            let data = view.updates.entry(name.to_owned()).or_default();
            data.resize(data.len().max(values.len()), 0);
            data[..values.len()].copy_from_slice(values);
            self.view_words += values.len();
            return Ok(());
        }
        stage_prefix(
            target,
            self.host.buffers[name].size() / 4,
            &mut self.dirty,
            name,
            values,
        )
    }
    pub fn subview(&mut self, value: &Value) -> Result<(), String> {
        if self.views.len() >= 7 {
            return Err("too many application subviews".into());
        }
        self.views.push(Subview {
            regions: checked_regions(value, dimensions())?,
            updates: BTreeMap::new(),
        });
        Ok(())
    }
    pub fn render_command(&mut self, command: &crate::model::Command) -> Result<(), String> {
        use crate::model::Command;
        match command {
            Command::Upload(name, words) => self.upload(name, words),
            Command::Effect("Subview", value) => self.subview(value),
            _ => Ok(()),
        }
    }
    fn check_draws(&self) -> Result<(), String> {
        for (vertices, instances, source) in &self.draws {
            let count = source
                .map(|name| self.words[name][0] as u64)
                .unwrap_or(*instances);
            if vertices * count > 67_108_864 {
                return Err("application draw exceeds vertex budget".into());
            }
        }
        Ok(())
    }
    pub fn submit(&mut self, present: bool) -> Result<(), String> {
        self.submit_for_replay(present, false)
    }
    // A recovery check destroys the device after reading this frame, then
    // submits it again without running another tick. Keep its base prefixes
    // and subviews until that second submit, exactly as for a failed draw.
    pub fn submit_for_replay(&mut self, present: bool, repeat: bool) -> Result<(), String> {
        self.try_submit(present, repeat).map_err(String::from)
    }
    pub(crate) fn try_submit(&mut self, present: bool, repeat: bool) -> Result<(), DrawError> {
        if present {
            self.check_draws()?;
        }
        self.host.draw(
            &self.words,
            &self.dirty,
            present,
            &[],
            self.views.is_empty(),
        )?;
        if !self.views.is_empty() {
            // Retain just the pre-frame prefixes touched by subviews until
            // presentation succeeds. Recovery can then retry the whole frame.
            let mut saved = BTreeMap::new();
            let result = self.draw_subviews(present, &mut saved);
            if result.is_err() || repeat {
                self.words.append(&mut saved);
                return result;
            }
            self.views.clear();
            self.view_words = 0;
        }
        self.dirty.clear();
        Ok(())
    }
    fn draw_subviews(&mut self, present: bool, saved: &mut assets::Words) -> Result<(), DrawError> {
        for (i, layer) in self.views.iter().enumerate() {
            let mut dirty = BTreeMap::new();
            for (name, data) in &layer.updates {
                let prefix = self.words.get_mut(name).ok_or_else(|| "unknown subview buffer".to_owned())?;
                saved.entry(name.clone()).or_insert_with(|| prefix.clone());
                stage_prefix(
                    prefix,
                    self.host.buffers[name].size() / 4,
                    &mut dirty,
                    name,
                    data,
                )?;
            }
            if present {
                self.check_draws()?;
            }
            self.host.draw(
                &self.words,
                &dirty,
                present,
                &layer.regions,
                i + 1 == self.views.len(),
            )?;
        }
        Ok(())
    }
    pub fn finish(&mut self) -> Result<(), String> {
        self.host.finish().map_err(String::from)
    }
    pub fn pixels(&mut self) -> Result<Vec<u8>, String> {
        self.host.pixels()
    }
    pub fn recover(&mut self) -> Result<(), String> {
        let size = self.host.size();
        self.host = Graphics::new(self.window.as_ref(), &mut self.words, size)?;
        self.dirty.clear();
        Ok(())
    }
    pub fn simulate_loss(&mut self) -> Result<(), String> {
        self.host.finish()?;
        self.host.device.destroy();
        self.recover()
    }
}

/// Run on a native adapter with an application that declares a nonempty buffer.
/// Keep a small unsubmitted queue as a negative control. The counters must
/// observe that queue before the normal skipped-frame path can pass.
#[cfg(all(test, feature = "application-proof"))]
#[test]
fn skipped_uploads_retire_and_preserve_buffer() -> Result<(), String> {
    let mut app = Renderer::new(None)?;
    let name = app
        .words
        .iter()
        .find(|(_, v)| !v.is_empty())
        .ok_or("proof fixture requires a bound buffer")?
        .0
        .clone();
    app.submit(false)?;
    let live = |app: &Renderer| app.host.device.get_internal_counters().hal.buffers.read();
    let baseline = live(&app);
    if baseline <= 0 {
        return Err("adapter does not expose live buffer counts".into());
    }
    for i in 0..8u32 {
        app.host
            .queue
            .write_buffer(&app.host.buffers[&name], 0, &i.to_le_bytes());
    }
    let pending = live(&app);
    if pending <= baseline {
        return Err("negative control did not retain upload buffers".into());
    }
    app.host.queue.submit([]);
    app.finish()?;
    let retired = live(&app);
    if retired >= pending {
        return Err("negative control did not retire".into());
    }
    for i in 0..128u32 {
        app.upload(&name, &[0xc0ffee00 | i])?;
        app.submit(false)?;
        if live(&app) > retired {
            return Err(format!("skipped upload {i} retained staging memory"));
        }
    }
    let bytes = encode(&app.words[&name]);
    let size = bytes.len() as u64;
    let gpu = &app.host;
    let readback = gpu.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("application skipped upload check"),
        size,
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let mut encoder = gpu.device.create_command_encoder(&Default::default());
    encoder.copy_buffer_to_buffer(&gpu.buffers[&name], 0, &readback, 0, size);
    let index = gpu.queue.submit([encoder.finish()]);
    let (tx, rx) = std::sync::mpsc::channel();
    readback.map_async(wgpu::MapMode::Read, .., move |result| {
        let _ = tx.send(result);
    });
    gpu.wait(Some(index))?;
    rx.recv_timeout(Duration::from_secs(10))
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    if readback.get_mapped_range(..).map_err(|e| e.to_string())?[..] != bytes {
        return Err("final upload readback differs".into());
    }
    readback.unmap();
    Ok(())
}
