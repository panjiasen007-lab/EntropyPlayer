//! 31 段图形 EQ 的频点、预设与增益纪律。
//!
//! 需求 6.4 节：1/3 倍频程、±12 dB、步进 0.5 dB、默认全旁路。
//! 真实实现中 RBJ 系数在此预计算，再由引擎通过原子引用整体替换；
//! 音频回调只读，不做三角函数与分配。

pub const BAND_COUNT: usize = 31;

/// 1/3 倍频程中心频率（Hz），顺序不可变。
pub const EQ_FREQS: [f32; BAND_COUNT] = [
    20.0, 25.0, 31.5, 40.0, 50.0, 63.0, 80.0, 100.0, 125.0, 160.0, 200.0, 250.0, 315.0, 400.0,
    500.0, 630.0, 800.0, 1000.0, 1250.0, 1600.0, 2000.0, 2500.0, 3150.0, 4000.0, 5000.0, 6300.0,
    8000.0, 10000.0, 12500.0, 16000.0, 20000.0,
];

pub const EQ_LABELS: [&str; BAND_COUNT] = [
    "20", "25", "31.5", "40", "50", "63", "80", "100", "125", "160", "200", "250", "315", "400",
    "500", "630", "800", "1k", "1.25k", "1.6k", "2k", "2.5k", "3.15k", "4k", "5k", "6.3k", "8k",
    "10k", "12.5k", "16k", "20k",
];

pub const PRESET_KEYS: [&str; 8] = [
    "classical",
    "pop",
    "rock",
    "jazz",
    "vocal",
    "bass",
    "light",
    "electronic",
];

pub fn preset_name(key: &str) -> Option<&'static str> {
    match key {
        "flat" => Some("平直"),
        "classical" => Some("古典"),
        "pop" => Some("流行"),
        "rock" => Some("摇滚"),
        "jazz" => Some("爵士"),
        "vocal" => Some("人声"),
        "bass" | "low" => Some("重低音"),
        "light" => Some("轻音乐"),
        "electronic" => Some("电子"),
        _ => None,
    }
}

/// 预设增益曲线；与前端八种节目类型预设同构。旧 key `low / high` 作为别名保留。
pub fn preset_gains(key: &str) -> Option<[f32; BAND_COUNT]> {
    let mut gains = [0.0f32; BAND_COUNT];
    for (i, f) in EQ_FREQS.iter().enumerate() {
        gains[i] = match key {
            "flat" => 0.0,
            "classical" => {
                if *f < 150.0 {
                    2.0
                } else if (250.0..450.0).contains(f) {
                    -1.0
                } else if (2000.0..5000.0).contains(f) {
                    1.0
                } else if *f > 9000.0 {
                    1.5
                } else {
                    0.0
                }
            }
            "pop" => {
                if *f < 120.0 {
                    2.5
                } else if (250.0..600.0).contains(f) {
                    -1.0
                } else if (1600.0..4000.0).contains(f) {
                    2.5
                } else if *f > 9000.0 {
                    1.5
                } else {
                    0.0
                }
            }
            "rock" => {
                if *f < 130.0 {
                    3.5
                } else if (300.0..800.0).contains(f) {
                    -2.0
                } else if (2000.0..5000.0).contains(f) {
                    2.5
                } else if *f > 7000.0 {
                    2.0
                } else {
                    0.0
                }
            }
            "jazz" => {
                if *f < 140.0 {
                    2.0
                } else if (200.0..500.0).contains(f) {
                    -1.5
                } else if (1500.0..3000.0).contains(f) {
                    1.0
                } else if *f > 8000.0 {
                    1.5
                } else {
                    0.0
                }
            }
            "vocal" => {
                if *f < 120.0 {
                    -1.0
                } else if (200.0..500.0).contains(f) {
                    -2.0
                } else if (1600.0..4000.0).contains(f) {
                    3.0
                } else if *f > 8000.0 {
                    -1.0
                } else {
                    0.0
                }
            }
            "bass" | "low" => {
                if *f < 120.0 {
                    6.0
                } else if *f < 260.0 {
                    2.0
                } else if (260.0..600.0).contains(f) {
                    -1.5
                } else if *f > 9000.0 {
                    1.0
                } else {
                    0.0
                }
            }
            "light" => {
                if *f < 200.0 {
                    0.5
                } else if (800.0..2500.0).contains(f) {
                    1.5
                } else if *f > 10000.0 {
                    1.5
                } else {
                    0.0
                }
            }
            "electronic" => {
                if *f < 180.0 {
                    4.0
                } else if (300.0..800.0).contains(f) {
                    -2.0
                } else if (2500.0..6000.0).contains(f) {
                    2.0
                } else if *f > 9000.0 {
                    2.5
                } else {
                    0.0
                }
            }
            _ => return None,
        };
    }
    Some(gains)
}

/// 量化到 0.5 dB 并收敛到 ±12 dB。
pub fn clamp_gain(db: f32) -> f32 {
    if !db.is_finite() {
        return 0.0;
    }
    let clamped = db.clamp(-12.0, 12.0);
    (clamped * 2.0).round() / 2.0
}

pub fn validate_bands(bands: &[f32]) -> Result<(), &'static str> {
    if bands.len() != BAND_COUNT {
        return Err("EQ_BAND_COUNT_MISMATCH");
    }
    for (i, band) in bands.iter().enumerate() {
        if !band.is_finite() {
            return Err("EQ_GAIN_NOT_FINITE");
        }
        if *band < -12.0 || *band > 12.0 {
            return Err("EQ_GAIN_OUT_OF_RANGE");
        }
        if ((*band * 2.0).fract()).abs() > 1e-4 {
            return Err("EQ_GAIN_STEP");
        }
        if !EQ_FREQS[i].is_finite() {
            return Err("EQ_FREQ_INVALID");
        }
    }
    Ok(())
}

/// 曲线插值（用于 UI 曲线预览；回调内禁止调用）。
pub fn interpolate_db(bands: &[f32; BAND_COUNT], freq: f32) -> f32 {
    if bands.len() != BAND_COUNT || !freq.is_finite() || freq <= 0.0 {
        return 0.0;
    }
    if freq <= EQ_FREQS[0] {
        return bands[0];
    }
    if freq >= EQ_FREQS[BAND_COUNT - 1] {
        return bands[BAND_COUNT - 1];
    }
    for i in 0..BAND_COUNT - 1 {
        let lo = EQ_FREQS[i];
        let hi = EQ_FREQS[i + 1];
        if freq >= lo && freq <= hi {
            let t = (freq.ln() - lo.ln()) / (hi.ln() - lo.ln());
            return bands[i] * (1.0 - t) + bands[i + 1] * t;
        }
    }
    0.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frequencies_are_one_third_octave_ascending() {
        assert_eq!(EQ_FREQS.len(), BAND_COUNT);
        for pair in EQ_FREQS.windows(2) {
            assert!(pair[1] > pair[0]);
            let ratio = pair[1] / pair[0];
            // 标准频点是名义值（如 12.5k → 16k = 1.28），允许 3% 的取整偏差。
            assert!(
                (ratio - 1.2599).abs() < 0.03,
                "1/3 octave ratio off: {ratio}"
            );
        }
    }

    #[test]
    fn flat_preset_is_all_zero_and_in_range() {
        let flat = preset_gains("flat").unwrap();
        assert!(flat.iter().all(|g| *g == 0.0));
        assert!(validate_bands(&flat).is_ok());
    }

    #[test]
    fn all_presets_are_valid() {
        for key in PRESET_KEYS {
            let gains = preset_gains(key).expect("preset exists");
            assert!(validate_bands(&gains).is_ok(), "preset {key} invalid");
        }
        assert!(preset_gains("nope").is_none());
    }

    #[test]
    fn gain_is_clamped_and_quantized() {
        assert_eq!(clamp_gain(20.0), 12.0);
        assert_eq!(clamp_gain(-20.0), -12.0);
        assert_eq!(clamp_gain(3.26), 3.5);
        assert_eq!(clamp_gain(f32::NAN), 0.0);
    }

    #[test]
    fn invalid_bands_are_rejected() {
        let mut bands = [0.0; BAND_COUNT];
        bands[3] = 12.5;
        assert_eq!(validate_bands(&bands), Err("EQ_GAIN_OUT_OF_RANGE"));
        bands[3] = 0.25;
        assert_eq!(validate_bands(&bands), Err("EQ_GAIN_STEP"));
        assert_eq!(validate_bands(&[0.0; 5]), Err("EQ_BAND_COUNT_MISMATCH"));
    }

    #[test]
    fn interpolation_hits_band_centers() {
        let mut bands = [0.0; BAND_COUNT];
        bands[17] = 6.0;
        assert!((interpolate_db(&bands, 1000.0) - 6.0).abs() < 1e-4);
        assert!((interpolate_db(&bands, 10.0) - 0.0).abs() < 1e-4);
    }
}
