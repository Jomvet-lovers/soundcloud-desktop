use std::io::Cursor;
use std::num::NonZero;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use rodio::mixer::Mixer;
use rodio::source::SeekError;
use rodio::{Decoder, Player, Source};
use sha2::{Digest, Sha256};

use crate::audio::analyser::{AnalyserBuffer, AnalyserSource};
use crate::audio::eq::{EqSource, GainSource};
use crate::audio::resample::{ResampleSource, SpeedSource};
use crate::audio::types::{
    ChannelCount, EqParams, NORMALIZATION_ANALYSIS_SAMPLES, NORMALIZATION_BLOCK_SAMPLES,
    NORMALIZATION_MAX_ATTENUATION_DB, NORMALIZATION_MAX_BOOST_DB, NORMALIZATION_TARGET_PEAK,
    NORMALIZATION_TARGET_RMS, SampleRate,
};

const NORMALIZATION_CACHE_VERSION: u8 = 2;

pub fn is_ogg_opus(bytes: &[u8]) -> bool {
    // OpusHead appears at byte 28 in a standard OGG Opus header page
    bytes.len() >= 36
        && &bytes[0..4] == b"OggS"
        && bytes[..bytes.len().min(64)]
            .windows(8)
            .any(|w| w == b"OpusHead")
}

struct OpusSource<R: std::io::Read + std::io::Seek> {
    reader: ogg::reading::PacketReader<R>,
    decoder: audiopus::coder::Decoder,
    channels: ChannelCount,
    /// Reused max-size decode buffer (5760 samples/channel = 120 ms at 48 kHz).
    /// Decoding straight into it avoids a ~46 KB allocation per Opus packet.
    buffer: Vec<f32>,
    buf_pos: usize,
    buf_len: usize,
    serial: u32,
    pre_skip: usize,
    samples_skipped: usize,
}

impl OpusSource<Cursor<Vec<u8>>> {
    fn new(data: Vec<u8>) -> Result<Self, String> {
        Self::from_reader(Cursor::new(data))
    }
}

impl<R: std::io::Read + std::io::Seek> OpusSource<R> {
    fn from_reader(reader: R) -> Result<Self, String> {
        let mut reader = ogg::reading::PacketReader::new(reader);

        let head_pkt = reader
            .read_packet()
            .map_err(|e| format!("OGG read error: {}", e))?
            .ok_or("No OpusHead packet")?;

        let head = &head_pkt.data;
        if head.len() < 19 || &head[..8] != b"OpusHead" {
            return Err("Invalid OpusHead".into());
        }

        let serial = head_pkt.stream_serial();
        let ch_count = head[9];
        let pre_skip = u16::from_le_bytes([head[10], head[11]]) as usize;
        let opus_ch = if ch_count == 1 {
            audiopus::Channels::Mono
        } else {
            audiopus::Channels::Stereo
        };

        reader
            .read_packet()
            .map_err(|e| format!("OGG read error: {}", e))?;

        let decoder = audiopus::coder::Decoder::new(audiopus::SampleRate::Hz48000, opus_ch)
            .map_err(|e| format!("Opus decoder error: {:?}", e))?;

        let channel_count = if ch_count == 1 { 1u16 } else { 2u16 };

        let channels = channel_count as usize;
        Ok(Self {
            reader,
            decoder,
            channels: NonZero::new(channel_count).unwrap(),
            buffer: vec![0.0f32; 5760 * channels],
            buf_pos: 0,
            buf_len: 0,
            serial,
            pre_skip: pre_skip * channel_count as usize,
            samples_skipped: 0,
        })
    }

    fn decode_next_packet(&mut self) -> bool {
        loop {
            match self.reader.read_packet() {
                Ok(Some(pkt)) => {
                    if pkt.data.is_empty() {
                        continue;
                    }
                    let channels = self.channels.get() as usize;
                    match self
                        .decoder
                        .decode_float(Some(&pkt.data), &mut self.buffer, false)
                    {
                        Ok(samples_per_ch) => {
                            let total = samples_per_ch * channels;
                            let mut start = 0usize;
                            if self.samples_skipped < self.pre_skip {
                                let skip = (self.pre_skip - self.samples_skipped).min(total);
                                self.samples_skipped += skip;
                                if skip >= total {
                                    continue;
                                }
                                start = skip;
                            }
                            self.buf_pos = start;
                            self.buf_len = total;
                            return true;
                        }
                        Err(_) => continue,
                    }
                }
                _ => return false,
            }
        }
    }
}

impl<R: std::io::Read + std::io::Seek> Iterator for OpusSource<R> {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        if self.buf_pos >= self.buf_len && !self.decode_next_packet() {
            return None;
        }
        let sample = self.buffer[self.buf_pos];
        self.buf_pos += 1;
        Some(sample)
    }
}

impl<R: std::io::Read + std::io::Seek> Source for OpusSource<R> {
    fn current_span_len(&self) -> Option<usize> {
        None
    }

    fn channels(&self) -> ChannelCount {
        self.channels
    }

    fn sample_rate(&self) -> SampleRate {
        NonZero::new(48000).unwrap()
    }

    fn total_duration(&self) -> Option<Duration> {
        None
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        let target_gp = (pos.as_secs_f64() * 48000.0) as u64;

        match self.reader.seek_absgp(Some(self.serial), target_gp) {
            Ok(_) => {
                let opus_ch = if self.channels.get() == 1 {
                    audiopus::Channels::Mono
                } else {
                    audiopus::Channels::Stereo
                };
                self.decoder =
                    audiopus::coder::Decoder::new(audiopus::SampleRate::Hz48000, opus_ch).map_err(
                        |_| SeekError::NotSupported {
                            underlying_source: "opus decoder reinit failed",
                        },
                    )?;
                self.buf_len = 0;
                self.buf_pos = 0;
                self.samples_skipped = self.pre_skip;
                Ok(())
            }
            Err(_) => Err(SeekError::NotSupported {
                underlying_source: "ogg seek failed",
            }),
        }
    }
}

fn normalization_cache_file(cache_dir: &Path, cache_key: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(cache_key.as_bytes());
    let hash = hex::encode(hasher.finalize());
    cache_dir.join(format!("{hash}.gain"))
}

fn read_cached_normalization_gain(
    cache_dir: Option<&Path>,
    cache_key: Option<&str>,
) -> Option<f32> {
    let path = normalization_cache_file(cache_dir?, cache_key?);
    let raw = std::fs::read_to_string(path).ok()?;
    let (version, value) = raw.trim().split_once(':')?;
    if version != NORMALIZATION_CACHE_VERSION.to_string() {
        return None;
    }
    value.parse::<f32>().ok()
}

fn write_cached_normalization_gain(cache_dir: Option<&Path>, cache_key: Option<&str>, gain: f32) {
    let Some(cache_dir) = cache_dir else {
        return;
    };
    let Some(cache_key) = cache_key else {
        return;
    };

    if std::fs::create_dir_all(cache_dir).is_err() {
        return;
    }

    let path = normalization_cache_file(cache_dir, cache_key);
    let _ = std::fs::write(path, format!("{NORMALIZATION_CACHE_VERSION}:{gain:.6}"));
}

fn normalization_gain_from_samples<I>(samples: I) -> f32
where
    I: IntoIterator<Item = f32>,
{
    let mut peak = 0.0f64;
    let mut count = 0usize;
    let mut block_sum_sq = 0.0f64;
    let mut block_count = 0usize;
    let mut block_powers = Vec::new();

    for sample in samples.into_iter().take(NORMALIZATION_ANALYSIS_SAMPLES) {
        let value = sample as f64;
        let abs = value.abs();
        peak = peak.max(abs);
        block_sum_sq += value * value;
        block_count += 1;
        count += 1;

        if block_count >= NORMALIZATION_BLOCK_SAMPLES {
            block_powers.push(block_sum_sq / block_count as f64);
            block_sum_sq = 0.0;
            block_count = 0;
        }
    }

    if block_count > 0 {
        block_powers.push(block_sum_sq / block_count as f64);
    }

    if count == 0 {
        return 1.0;
    }

    if block_powers.is_empty() {
        return 1.0;
    }

    block_powers.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let keep_from = ((block_powers.len() as f64) * 0.4).floor() as usize;
    let kept = &block_powers[keep_from.min(block_powers.len().saturating_sub(1))..];
    let gated_power = kept.iter().copied().sum::<f64>() / kept.len() as f64;
    let rms = gated_power.sqrt().max(1e-6);
    let target_gain = NORMALIZATION_TARGET_RMS / rms;
    let peak_safe_gain = if peak > 0.0 {
        NORMALIZATION_TARGET_PEAK / peak
    } else {
        target_gain
    };

    let max_boost = 10f64.powf(NORMALIZATION_MAX_BOOST_DB / 20.0);
    let max_attenuation = 10f64.powf(NORMALIZATION_MAX_ATTENUATION_DB / 20.0);
    let gain = target_gain
        .min(peak_safe_gain)
        .clamp(max_attenuation, max_boost);

    if (gain - 1.0).abs() < 0.05 {
        1.0
    } else {
        gain as f32
    }
}

fn compute_normalization_gain(bytes: &[u8]) -> Result<f32, String> {
    if is_ogg_opus(bytes) {
        return OpusSource::new(bytes.to_vec())
            .map(normalization_gain_from_samples)
            .map_err(|e| format!("Failed to decode: {}", e));
    }
    match Decoder::new(Cursor::new(bytes.to_vec())) {
        Ok(source) => Ok(normalization_gain_from_samples(source)),
        Err(_) => OpusSource::new(bytes.to_vec())
            .map(normalization_gain_from_samples)
            .map_err(|e| format!("Failed to decode: {}", e)),
    }
}

pub fn resolve_normalization_gain(
    bytes: &[u8],
    cache_dir: Option<&Path>,
    cache_key: Option<&str>,
) -> Result<f32, String> {
    if let Some(gain) = read_cached_normalization_gain(cache_dir, cache_key) {
        return Ok(gain);
    }

    let gain = compute_normalization_gain(bytes)?;
    write_cached_normalization_gain(cache_dir, cache_key, gain);
    Ok(gain)
}

/// Gain for a track that is still downloading. The analysis only looks at the
/// first 30 s of audio, so a prefix that covers them yields the same gain as the
/// finished file, and playback starts at the right loudness with no step when
/// the completed bytes replace the stream. Not cached: a prefix may cut the
/// analysis short for very short tracks, and the full bytes are analyzed again
/// on finalize.
pub fn resolve_prefix_normalization_gain(
    bytes: &[u8],
    cache_dir: Option<&Path>,
    cache_key: Option<&str>,
) -> f32 {
    if let Some(gain) = read_cached_normalization_gain(cache_dir, cache_key) {
        return gain;
    }
    compute_normalization_gain(bytes).unwrap_or(1.0)
}

pub fn create_player_from_bytes(
    bytes: &[u8],
    mixer: &Mixer,
    volume: f32,
    normalization_gain: f32,
    start_paused: bool,
    output_sample_rate: u32,
    speed: std::sync::Arc<std::sync::atomic::AtomicU32>,
    eq_params: Arc<RwLock<EqParams>>,
    analyser_buffer: Arc<AnalyserBuffer>,
) -> Result<(Player, Option<f64>), String> {
    let player = Player::connect_new(mixer);
    player.set_volume(volume);
    if start_paused {
        player.pause();
    }

    let duration;
    if is_ogg_opus(bytes) {
        let source =
            OpusSource::new(bytes.to_vec()).map_err(|e| format!("Failed to decode: {}", e))?;
        duration = source.total_duration().map(|d| d.as_secs_f64());
        let source = SpeedSource::new(source, speed.clone());
        let source = ResampleSource::new(source, output_sample_rate);
        player.append(AnalyserSource::new(
            EqSource::new(GainSource::new(source, normalization_gain), eq_params),
            analyser_buffer,
        ));
    } else if let Ok(source) = {
        // In-memory data: rodio needs an explicit byte length for reliable
        // random-access seeking. Without it, a backwards seek can drop the
        // symphonia MP4 reader into EOF, which the tick thread then reports as
        // a track end (jumping to the next track mid-drag).
        let data = bytes.to_vec();
        let len = data.len() as u64;
        Decoder::builder()
            .with_data(Cursor::new(data))
            .with_byte_len(len)
            .build()
    } {
        duration = source.total_duration().map(|d| d.as_secs_f64());
        let source = SpeedSource::new(source, speed.clone());
        let source = ResampleSource::new(source, output_sample_rate);
        player.append(AnalyserSource::new(
            EqSource::new(GainSource::new(source, normalization_gain), eq_params),
            analyser_buffer,
        ));
    } else {
        let source =
            OpusSource::new(bytes.to_vec()).map_err(|e| format!("Failed to decode: {}", e))?;
        duration = source.total_duration().map(|d| d.as_secs_f64());
        let source = SpeedSource::new(source, speed.clone());
        let source = ResampleSource::new(source, output_sample_rate);
        player.append(AnalyserSource::new(
            EqSource::new(GainSource::new(source, normalization_gain), eq_params),
            analyser_buffer,
        ));
    }

    Ok((player, duration))
}

/// Player over a live download (see `audio::stream_buffer`). There is no
/// in-memory byte length up front: `byte_len` is the advertised `Content-Length`
/// (or the final size once complete) so durations and seeks use the real scale,
/// while reads past the received bytes block until more arrive.
#[allow(clippy::too_many_arguments)]
pub fn create_player_from_stream(
    reader: super::stream_buffer::StreamReader,
    mixer: &Mixer,
    volume: f32,
    normalization_gain: f32,
    start_paused: bool,
    output_sample_rate: u32,
    byte_len: Option<u64>,
    speed: std::sync::Arc<std::sync::atomic::AtomicU32>,
    eq_params: Arc<RwLock<EqParams>>,
    analyser_buffer: Arc<AnalyserBuffer>,
) -> Result<(Player, Option<f64>), String> {
    let player = Player::connect_new(mixer);
    player.set_volume(volume);
    if start_paused {
        player.pause();
    }

    let mut builder = Decoder::builder().with_data(reader);
    // Declaring a length also makes the source seekable, which requires the
    // reader to answer `SeekFrom::End`; only claim it when the origin told us.
    if let Some(len) = byte_len {
        builder = builder.with_byte_len(len).with_seekable(true);
    }
    let source = builder
        .build()
        .map_err(|e| format!("Failed to decode stream: {e}"))?;
    let duration = source.total_duration().map(|d| d.as_secs_f64());
    let source = SpeedSource::new(source, speed);
    let source = ResampleSource::new(source, output_sample_rate);
    player.append(AnalyserSource::new(
        EqSource::new(GainSource::new(source, normalization_gain), eq_params),
        analyser_buffer,
    ));

    Ok((player, duration))
}
