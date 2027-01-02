//! Invokes the JDK `javac` semantic shim (`shim/JavaLabelShim.java`).

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use devmap_extract::subprocess::{self, Bounds, Failure};

use crate::run::{build_labels, Outcome, Record, ShimOutput};

#[derive(Debug, Clone)]
pub struct JavaConfig {
    pub javac: PathBuf,
    pub java: PathBuf,
    pub shim: PathBuf,
    pub classpath: Option<String>,
    pub max_sites: usize,
    /// How long the whole run may take. When it passes, the JVM is killed and
    /// every file it had not reported is counted as missing (exit 3).
    pub overall_budget: Duration,
    pub trace: bool,
}

impl Default for JavaConfig {
    fn default() -> Self {
        let shim = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("shim/JavaLabelShim.java");
        Self {
            javac: PathBuf::from("javac"),
            java: PathBuf::from("java"),
            shim,
            classpath: None,
            max_sites: 2_000_000,
            overall_budget: Duration::from_secs(2 * 60 * 60),
            trace: false,
        }
    }
}

/// Verify that `javac`, `java`, and the shim source file are available.
pub fn check_prerequisites(config: &JavaConfig) -> Result<String, String> {
    if !config.shim.is_file() {
        return Err(format!("javac shim not found at {}", config.shim.display()));
    }
    let out = Command::new(&config.javac)
        .arg("-version")
        .output()
        .map_err(|e| format!("failed to run {}: {e}", config.javac.display()))?;
    if !out.status.success() {
        return Err(format!(
            "{} -version exited with {}",
            config.javac.display(),
            out.status
        ));
    }
    let ver = String::from_utf8_lossy(&out.stdout);
    let ver = if ver.trim().is_empty() {
        String::from_utf8_lossy(&out.stderr).into_owned()
    } else {
        ver.into_owned()
    };
    let java_out = Command::new(&config.java)
        .arg("-version")
        .output()
        .map_err(|e| format!("failed to run {}: {e}", config.java.display()))?;
    if !java_out.status.success() {
        return Err(format!(
            "{} -version exited with {}",
            config.java.display(),
            java_out.status
        ));
    }
    Ok(ver.lines().next().unwrap_or("javac").trim().to_string())
}

/// Label every Java file in `root` using JDK `javac` semantic resolution.
///
/// A run that [`JavaConfig::overall_budget`] stops still returns: what the shim
/// reported is real, and the report counts the files it did not reach.
pub fn label_checkout(root: &Path, config: &JavaConfig) -> Result<Outcome, String> {
    let deadline = Instant::now() + config.overall_budget;
    let _javac_ver = check_prerequisites(config)?;
    let canon_root = std::fs::canonicalize(root).map_err(|e| format!("{}: {e}", root.display()))?;

    let (discovered, _) = devmap_extract::collect_sources_with_report(&canon_root)
        .map_err(|e| format!("discover sources in {}: {e}", canon_root.display()))?;
    let mut sources: Vec<(String, String)> = Vec::new();
    for (rel, src) in discovered {
        if devmap_extract::detect_language(Path::new(&rel)) != "java" {
            continue;
        }
        sources.push((rel, src));
    }
    sources.sort_by(|a, b| a.0.cmp(&b.0));

    let temp_dir = std::env::temp_dir().join(format!(
        "devmap-javalabel-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos())
    ));
    std::fs::create_dir_all(&temp_dir)
        .map_err(|e| format!("create temp dir {}: {e}", temp_dir.display()))?;

    let result = run_shim(&canon_root, &sources, config, &temp_dir, deadline);
    let _ = std::fs::remove_dir_all(&temp_dir);
    let shim_out = result?;
    Ok(build_labels(
        &sources,
        &shim_out,
        config.max_sites,
        config.trace,
    ))
}

fn run_shim(
    root: &Path,
    sources: &[(String, String)],
    config: &JavaConfig,
    temp_dir: &Path,
    deadline: Instant,
) -> Result<ShimOutput, String> {
    let classes_dir = temp_dir.join("classes");
    std::fs::create_dir_all(&classes_dir).map_err(|e| format!("create classes dir: {e}"))?;

    // Compile JavaLabelShim.java into temp_dir/classes.
    let mut javac = subprocess::session_command(&config.javac);
    javac.arg("-d").arg(&classes_dir).arg(&config.shim);
    let compile = match subprocess::run_bounded(
        &mut javac,
        Bounds {
            deadline: deadline.saturating_duration_since(Instant::now()),
            stdout_cap: 64 * 1024,
            stderr_cap: 64 * 1024,
        },
    ) {
        Ok(compile) => compile,
        Err(Failure::Deadline { .. }) => return Ok(stopped_by_deadline(ShimOutput::default())),
        Err(e) => return Err(format!("failed to compile javac shim: {e}")),
    };
    if !compile.status.success() {
        return Err(format!(
            "failed to compile {}: {}",
            config.shim.display(),
            String::from_utf8_lossy(&compile.stderr)
        ));
    }

    let files_list = temp_dir.join("files.txt");
    let list_body: String = sources.iter().map(|(rel, _)| format!("{rel}\n")).collect();
    std::fs::write(&files_list, list_body).map_err(|e| format!("write files list: {e}"))?;

    let mut cmd = subprocess::session_command(&config.java);
    cmd.arg("-cp")
        .arg(&classes_dir)
        .arg("JavaLabelShim")
        .arg(root)
        .arg(&files_list);
    if let Some(cp) = &config.classpath {
        cmd.arg(cp);
    }

    let mut session = subprocess::spawn_session(&mut cmd, Duration::from_secs(30))
        .map_err(|e| format!("failed to run JavaLabelShim: {e}"))?;
    drop(session.take_stdin());
    let mut pipe = session
        .take_stdout()
        .ok_or("JavaLabelShim has no stdout pipe")?;

    // The pipe is read on a thread of its own, so a JVM that goes quiet cannot
    // hold the deadline back. Killing it closes the pipe and ends the thread.
    let (send, chunks) = mpsc::channel::<std::io::Result<Vec<u8>>>();
    std::thread::spawn(move || {
        let mut buffer = vec![0u8; 64 * 1024];
        loop {
            let chunk = match pipe.read(&mut buffer) {
                Ok(0) => return,
                Ok(n) => Ok(buffer[..n].to_vec()),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => Err(e),
            };
            let failed = chunk.is_err();
            if send.send(chunk).is_err() || failed {
                return;
            }
        }
    });

    let mut stdout: Vec<u8> = Vec::new();
    let mut out_of_time = false;
    let mut read_error = None;
    loop {
        match chunks.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Ok(chunk)) => stdout.extend_from_slice(&chunk),
            Ok(Err(e)) => {
                read_error = Some(format!("reading the shim's output: {e}"));
                break;
            }
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {
                out_of_time = true;
                break;
            }
        }
    }
    let mut status = session.try_status();
    while status.is_none() && !out_of_time && read_error.is_none() {
        if Instant::now() >= deadline {
            out_of_time = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
        status = session.try_status();
    }
    session.kill();

    if out_of_time {
        // The kill can land in the middle of a line; only whole ones count.
        let whole = stdout
            .iter()
            .rposition(|&b| b == b'\n')
            .map_or(0, |i| i + 1);
        stdout.truncate(whole);
    }
    let mut parsed = parse_records(&String::from_utf8_lossy(&stdout));
    if out_of_time {
        return Ok(stopped_by_deadline(parsed));
    }
    if parsed.failure.is_none() {
        parsed.failure = read_error;
    }
    if let Some(status) = status.filter(|status| !status.success()) {
        if parsed.failure.is_none() {
            let stderr = session
                .stderr_tail(subprocess::SESSION_STDERR_EOF_DEADLINE)
                .text();
            parsed.failure = Some(format!("shim exited with {status}: {}", stderr.trim()));
        }
    }
    Ok(parsed)
}

fn stopped_by_deadline(mut parsed: ShimOutput) -> ShimOutput {
    parsed.failure = Some("the run's deadline passed".to_string());
    parsed
}

fn parse_records(stdout: &str) -> ShimOutput {
    let mut parsed = ShimOutput::default();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<Record>(trimmed) {
            Ok(Record::Start(s)) => parsed.start = Some(s),
            Ok(Record::File(f)) => {
                parsed.files.insert(f.file.clone(), f);
            }
            Ok(Record::Done(d)) => parsed.done = Some(d),
            Err(e) => {
                parsed.failure = Some(format!("malformed shim line: {e}"));
                break;
            }
        }
    }
    parsed
}
