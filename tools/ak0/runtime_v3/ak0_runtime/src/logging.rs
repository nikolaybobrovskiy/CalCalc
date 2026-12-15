//! Application-agnostic daily rotating file logger for standalone and Windows Service hosts.
use serde::Deserialize;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoggingConfig {
    pub folder: PathBuf,
    #[serde(default = "default_prefix")]
    pub prefix: String,
    #[serde(default = "default_keep_days")]
    pub keep_days: usize,
}

fn default_prefix() -> String {
    "service".to_string()
}

fn default_keep_days() -> usize {
    7
}

struct LoggerInner {
    folder: PathBuf,
    prefix: String,
    keep_days: usize,
    last_pruned_day: Mutex<Option<String>>,
    write_lock: Mutex<()>,
}

static GLOBAL_LOGGER: RwLock<Option<Arc<LoggerInner>>> = RwLock::new(None);
static CONSOLE_ECHO: AtomicBool = AtomicBool::new(true);

pub fn set_console_echo(enabled: bool) {
    CONSOLE_ECHO.store(enabled, Ordering::Relaxed);
}

fn valid_prefix(prefix: &str) -> bool {
    !prefix.is_empty()
        && prefix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn configure(config: LoggingConfig) -> Result<(), &'static str> {
    if !valid_prefix(&config.prefix) {
        return Err("invalid logging prefix");
    }
    fs::create_dir_all(&config.folder).map_err(|_| "cannot create log directory")?;
    let inner = Arc::new(LoggerInner {
        folder: config.folder,
        prefix: config.prefix,
        keep_days: config.keep_days.max(1),
        last_pruned_day: Mutex::new(None),
        write_lock: Mutex::new(()),
    });
    if let Ok(mut guard) = GLOBAL_LOGGER.write() {
        *guard = Some(inner);
    }
    Ok(())
}

pub fn init_from_env(default_prefix: &str, fallback_folder: Option<PathBuf>) {
    let folder = std::env::var_os("AK0_LOG_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or(fallback_folder);
    let Some(folder) = folder else {
        return;
    };
    let prefix = if valid_prefix(default_prefix) {
        default_prefix.to_string()
    } else {
        "service".to_string()
    };
    let _ = configure(LoggingConfig {
        folder,
        prefix,
        keep_days: 7,
    });
}

pub fn log_line(level: &str, message: &str) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let (day, stamp) = format_utc(now);
    let sanitized = message.replace(['\r', '\n'], " ");
    let line = format!("{stamp} [{level}] {sanitized}\n");

    if CONSOLE_ECHO.load(Ordering::Relaxed) {
        eprint!("{line}");
    }
    let logger = GLOBAL_LOGGER.read().ok().and_then(|g| g.clone());
    if let Some(logger) = logger {
        let _ = logger.write_entry(&day, &line);
    }
}

impl LoggerInner {
    fn write_entry(&self, day: &str, line: &str) -> std::io::Result<()> {
        let _guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        fs::create_dir_all(&self.folder)?;
        let path = self.folder.join(format!("{}-{day}.log", self.prefix));
        let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
        file.write_all(line.as_bytes())?;
        file.flush()?;
        drop(file);

        let should_prune = {
            let mut last = self
                .last_pruned_day
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if last.as_deref() != Some(day) {
                *last = Some(day.to_string());
                true
            } else {
                false
            }
        };
        if should_prune {
            let _ = prune_old_logs(&self.folder, &self.prefix, self.keep_days);
        }
        Ok(())
    }
}

fn prune_old_logs(folder: &Path, prefix: &str, keep_days: usize) -> std::io::Result<()> {
    let full_prefix = format!("{prefix}-");
    let mut matching: Vec<(String, PathBuf)> = Vec::new();
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(day) = name_str
            .strip_prefix(&full_prefix)
            .and_then(|s| s.strip_suffix(".log"))
        else {
            continue;
        };
        if day.len() == 8 && day.bytes().all(|b| b.is_ascii_digit()) {
            matching.push((day.to_string(), entry.path()));
        }
    }
    matching.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, old_path) in matching.into_iter().skip(keep_days.max(1)) {
        let _ = fs::remove_file(old_path);
    }
    Ok(())
}

/// Howard Hinnant's civil-from-days UTC calendar conversion (days since 1970-01-01).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m, d)
}

fn format_utc(unix_secs: u64) -> (String, String) {
    let days = (unix_secs / 86_400) as i64;
    let rem = unix_secs % 86_400;
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;
    let (y, m, d) = civil_from_days(days);
    let day = format!("{y:04}{m:02}{d:02}");
    let stamp = format!("{y:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z");
    (day, stamp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_formatting_matches_known_dates() {
        assert_eq!(
            format_utc(0),
            ("19700101".to_string(), "1970-01-01T00:00:00Z".to_string())
        );
        assert_eq!(
            format_utc(1_767_225_599),
            ("20251231".to_string(), "2025-12-31T23:59:59Z".to_string())
        );
    }

    #[test]
    fn daily_rotation_and_retention_preserve_unrelated_files() {
        let dir = std::env::temp_dir().join(format!("ak0-log-{}", crate::builtins::uuid_new_v4()));
        fs::create_dir_all(&dir).unwrap();
        for day in ["20261201", "20261202", "20261203", "20261204"] {
            fs::write(dir.join(format!("svc-{day}.log")), b"old\n").unwrap();
        }
        let unrelated = dir.join("notes.txt");
        fs::write(&unrelated, b"keep").unwrap();

        let inner = LoggerInner {
            folder: dir.clone(),
            prefix: "svc".to_string(),
            keep_days: 2,
            last_pruned_day: Mutex::new(None),
            write_lock: Mutex::new(()),
        };
        inner
            .write_entry("20261205", "2026-12-05T10:00:00Z [INFO] hello\n")
            .unwrap();

        assert!(dir.join("svc-20261205.log").exists());
        assert!(dir.join("svc-20261204.log").exists());
        assert!(!dir.join("svc-20261203.log").exists());
        assert!(!dir.join("svc-20261202.log").exists());
        assert!(!dir.join("svc-20261201.log").exists());
        assert!(unrelated.exists());
        assert!(fs::read_to_string(dir.join("svc-20261205.log"))
            .unwrap()
            .contains("[INFO] hello"));

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn invalid_prefix_is_rejected() {
        let err = configure(LoggingConfig {
            folder: std::env::temp_dir(),
            prefix: "../bad".to_string(),
            keep_days: 7,
        });
        assert!(err.is_err());
    }
}
