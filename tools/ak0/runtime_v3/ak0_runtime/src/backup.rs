//! Verified single-file snapshots and optional interval-based retention.
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type Error = Box<dyn std::error::Error + Send + Sync>;

fn create_private(path: &Path) -> io::Result<fs::File> {
    let mut opts = fs::OpenOptions::new();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    opts.create_new(true).write(true).open(path)
}

// Exclusive creation, but unlike a link the file is visible during the copy.
fn copy_new(tmp: &Path, dst: &Path, size: u64) -> io::Result<()> {
    let mut source = fs::File::open(tmp)?;
    let mut dest = create_private(dst)?;
    let result = io::copy(&mut source, &mut dest).and_then(|n| {
        if n != size {
            return Err(io::Error::other("snapshot size changed"));
        }
        dest.sync_all()
    });
    if result.is_err() {
        // Only clean up a file we created, never an existing destination.
        drop(dest);
        let _ = fs::remove_file(dst);
    }
    result
}

/// The target directory must be private. Never replace an existing destination.
pub fn backup_database(src: &Connection, dst: &Path) -> Result<u64, Error> {
    backup_with_link(src, dst, |tmp, dst| fs::hard_link(tmp, dst))
}

fn backup_with_link(
    src: &Connection,
    dst: &Path,
    link: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> Result<u64, Error> {
    let folder = dst.parent().ok_or("missing backup folder")?;
    fs::create_dir_all(folder)?;
    let mut nonce = [0; 16];
    getrandom::fill(&mut nonce).map_err(|_| "randomness unavailable")?;
    let tmp = folder.join(format!(".{}.tmp", hex::encode(nonce)));
    drop(create_private(&tmp)?);
    let result = (|| {
        src.execute(
            "VACUUM INTO ?1",
            [tmp.to_str().ok_or("invalid snapshot path")?],
        )?;
        let check = Connection::open_with_flags(&tmp, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let integrity: String = check.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if integrity != "ok" {
            return Err("snapshot integrity check failed".into());
        }
        drop(check);
        let file = fs::OpenOptions::new().write(true).open(&tmp)?;
        file.sync_all()?;
        let size = file.metadata()?.len();
        drop(file);
        // Atomic create-if-absent, including on Unix where rename can clobber.
        // On Windows non-NTFS volumes (FAT32/exFAT), CreateHardLinkW reports Win32 error 1/17/50.
        match link(&tmp, dst) {
            Ok(()) => (),
            Err(e)
                if matches!(e.kind(), ErrorKind::Unsupported | ErrorKind::CrossesDevices)
                    || (cfg!(windows) && matches!(e.raw_os_error(), Some(1 | 17 | 50))) =>
            {
                copy_new(&tmp, dst, size)?;
            }
            Err(e) => return Err(e.into()),
        }
        Ok(size)
    })();
    let _ = fs::remove_file(tmp);
    result
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Backups {
    pub folder: PathBuf,
    pub prefix: String,
    pub keep: usize,
    pub interval_seconds: u32,
}

impl Backups {
    fn files(&self, now: u64) -> Result<Vec<u64>, Error> {
        fs::create_dir_all(&self.folder)?;
        let mut times = Vec::new();
        let prefix = format!("{}-", self.prefix);
        for entry in fs::read_dir(&self.folder)? {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let name = entry.file_name();
            let stamp = name
                .to_str()
                .and_then(|n| n.strip_prefix(&prefix))
                .and_then(|n| n.strip_suffix(".db"))
                .filter(|s| s.len() == 16 && s.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|s| s.parse::<u64>().ok());
            if let Some(t) = stamp.filter(|&t| t <= now) {
                times.push(t);
            }
        }
        times.sort_unstable_by(|a, b| b.cmp(a));
        Ok(times)
    }

    fn path(&self, t: u64) -> PathBuf {
        self.folder.join(format!("{}-{t:016}.db", self.prefix))
    }

    fn tick(&self, source: &Path, now: u64) -> Result<u64, Error> {
        let interval = u64::from(self.interval_seconds);
        let files = self.files(now)?;
        if let Some(last) = files.first() {
            if now - last < interval {
                return Ok(interval - (now - last));
            }
        }
        let db = Connection::open_with_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        backup_database(&db, &self.path(now))?;
        for t in files.into_iter().skip(self.keep.max(1) - 1) {
            let old = self.path(t);
            if old.canonicalize()? != source.canonicalize()? {
                fs::remove_file(old)?;
            }
        }
        Ok(interval)
    }

    pub fn start(self, source: PathBuf) -> Result<(), &'static str> {
        if self.interval_seconds == 0
            || self.prefix.is_empty()
            || !self
                .prefix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        {
            return Err("invalid backup policy");
        }
        tokio::spawn(async move {
            loop {
                let (policy, path) = (self.clone(), source.clone());
                let result = tokio::task::spawn_blocking(move || {
                    policy.tick(
                        &path,
                        SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs(),
                    )
                })
                .await;
                let delay = match result {
                    Ok(Ok(seconds)) => seconds,
                    Ok(Err(err)) => {
                        crate::logging::log_line("ERROR", &format!("database backup failed: {err}"));
                        u64::from(self.interval_seconds)
                    }
                    Err(err) => {
                        crate::logging::log_line("ERROR", &format!("database backup task failed: {err}"));
                        u64::from(self.interval_seconds)
                    }
                };
                tokio::time::sleep(Duration::from_secs(delay)).await;
            }
        });
        Ok(())
    }
}

#[test]
fn link_fallback_copies_verified_snapshot_without_clobbering() {
    let folder = std::env::temp_dir().join(format!("snapshot-{}", crate::builtins::uuid_new_v4()));
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE x(v); INSERT INTO x VALUES(42);")
        .unwrap();
    let dst = folder.join("copy.db");
    for kind in [ErrorKind::Unsupported, ErrorKind::CrossesDevices] {
        let backup = || backup_with_link(&db, &dst, |_, _| Err(kind.into()));
        let size = backup().unwrap();
        assert_eq!(size, dst.metadata().unwrap().len());
        let check = Connection::open(&dst).unwrap();
        assert_eq!(
            check
                .query_row("SELECT v FROM x", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            42
        );
        drop(check);
        fs::write(&dst, b"existing").unwrap();
        assert!(backup().is_err());
        assert_eq!(fs::read(&dst).unwrap(), b"existing");
        fs::remove_file(&dst).unwrap();
    }
    #[cfg(windows)]
    {
        let size = backup_with_link(&db, &dst, |_, _| Err(io::Error::from_raw_os_error(1)))
            .unwrap();
        assert_eq!(size, dst.metadata().unwrap().len());
        fs::remove_file(&dst).unwrap();
    }
    assert!(backup_with_link(&db, &dst, |_, _| Err(ErrorKind::PermissionDenied.into())).is_err());
    fs::remove_dir(folder).unwrap(); // No final file or leaked temporary snapshots.
}

#[test]
fn verified_wal_and_strict_retention() {
    let folder = std::env::temp_dir().join(format!("snapshot-{}", crate::builtins::uuid_new_v4()));
    fs::create_dir(&folder).unwrap();
    let path = folder.join("main.db");
    let db = Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE x(v); INSERT INTO x VALUES(42);")
        .unwrap();
    let p = Backups {
        folder: folder.clone(),
        prefix: "copy".into(),
        interval_seconds: 10,
        keep: 1,
    };
    let other = folder.join("copy-premigrate.db");
    fs::write(&other, b"other").unwrap();
    fs::write(p.path(1000), b"future").unwrap();
    p.tick(&path, 100).unwrap();
    assert!(backup_database(&db, &p.path(100)).is_err());
    assert_eq!(p.tick(&path, 106).unwrap(), 4);
    p.tick(&path, 110).unwrap();
    assert!(other.exists() && p.path(1000).exists() && !p.path(100).exists());
    let check = Connection::open(p.path(110)).unwrap();
    assert_eq!(
        check
            .query_row("SELECT v FROM x", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        42
    );
    assert_eq!(
        check
            .query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    drop((check, db));
    fs::remove_dir_all(folder).unwrap();
}
