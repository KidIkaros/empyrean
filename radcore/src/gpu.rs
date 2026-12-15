use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GpuMetrics {
    pub card: String,
    pub vram_used_bytes: u64,
    pub vram_total_bytes: u64,
    pub vram_ratio: f64,
    pub gpu_busy_percent: Option<u64>,
    pub temp_c: Option<f64>,
    pub power_watts: Option<f64>,
}

fn read_u64(path: &Path) -> Option<u64> {
    fs::read_to_string(path).ok()?.trim().parse::<u64>().ok()
}

pub fn read_gpu_metrics() -> GpuMetrics {
    let drm = Path::new("/sys/class/drm");
    let Ok(entries) = fs::read_dir(drm) else {
        return GpuMetrics {
            vram_total_bytes: 17_095_983_104,
            ..Default::default()
        };
    };

    let mut card_names: Vec<String> = entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| {
            name.starts_with("card")
                && name.len() > 4
                && name[4..].chars().all(|c| c.is_ascii_digit())
        })
        .collect();
    card_names.sort();

    for card in card_names {
        let dev = drm.join(&card).join("device");
        let Some(total) = read_u64(&dev.join("mem_info_vram_total")) else {
            continue;
        };
        if total <= 2 * 1024 * 1024 * 1024 {
            continue;
        }
        let used = read_u64(&dev.join("mem_info_vram_used")).unwrap_or(0);
        let busy = read_u64(&dev.join("gpu_busy_percent"));

        let mut temp_c = None;
        let mut power_watts = None;
        if let Ok(hwmons) = fs::read_dir(dev.join("hwmon")) {
            if let Some(hw) = hwmons.flatten().next() {
                let hp = hw.path();
                if let Some(millideg) = read_u64(&hp.join("temp1_input")) {
                    temp_c = Some((millideg as f64) / 1000.0);
                }
                if let Some(microwatts) = read_u64(&hp.join("power1_average")) {
                    power_watts = Some((microwatts as f64) / 1_000_000.0);
                }
            }
        }

        let ratio = if total > 0 {
            (used as f64 / total as f64).clamp(0.0, 1.0)
        } else {
            0.0
        };
        return GpuMetrics {
            card,
            vram_used_bytes: used,
            vram_total_bytes: total,
            vram_ratio: ratio,
            gpu_busy_percent: busy,
            temp_c,
            power_watts,
        };
    }

    GpuMetrics {
        vram_total_bytes: 17_095_983_104,
        ..Default::default()
    }
}
