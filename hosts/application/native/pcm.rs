//! One unambiguous portable format for the native mixer and Web Audio.
//! PCM16 little endian stereo or mono WAV. Unknown metadata is skipped.
#[derive(Clone, Copy)]
#[allow(dead_code)]
pub struct Pcm<'a> {
    pub channels: u16,
    pub rate: u32,
    pub samples: &'a [u8],
}
pub fn read(bytes: &[u8]) -> Result<Pcm<'_>, String> {
    let bad = "expected PCM16 mono or stereo WAV";
    let u16 = |p: usize| u16::from_le_bytes(bytes[p..p + 2].try_into().unwrap());
    let u32 = |p: usize| u32::from_le_bytes(bytes[p..p + 4].try_into().unwrap());
    if bytes.len() < 12
        || &bytes[..4] != b"RIFF"
        || &bytes[8..12] != b"WAVE"
        || u32(4) as usize != bytes.len() - 8
    {
        return Err(bad.into());
    }
    let mut pos = 12;
    let mut fmt = None;
    let mut data = None;
    while pos < bytes.len() {
        if bytes.len() - pos < 8 {
            return Err("truncated WAV header".into());
        }
        let id = &bytes[pos..pos + 4];
        let size = u32(pos + 4) as usize;
        pos += 8;
        if size > bytes.len() - pos {
            return Err("truncated WAV chunk".into());
        }
        match id {
            b"fmt " => {
                if fmt.is_some() || size < 16 || u16(pos) != 1 || u16(pos + 14) != 16 {
                    return Err(bad.into());
                }
                let channels = u16(pos + 2);
                let rate = u32(pos + 4);
                if !(1..=2).contains(&channels)
                    || !(8000..=96000).contains(&rate)
                    || u16(pos + 12) != 2 * channels
                    || u32(pos + 8) != rate * u32::from(channels) * 2
                {
                    return Err(bad.into());
                }
                fmt = Some((channels, rate));
            }
            b"data" => {
                if data.replace(&bytes[pos..pos + size]).is_some() {
                    return Err("duplicate WAV samples".into());
                }
            }
            _ => {}
        }
        pos += size + (size % 2);
    }
    let (channels, rate) = fmt.ok_or(bad)?;
    let samples = data.ok_or(bad)?;
    if pos != bytes.len() || samples.is_empty() || samples.len() % (2 * channels as usize) != 0 {
        return Err(bad.into());
    }
    Ok(Pcm {
        channels,
        rate,
        samples,
    })
}
