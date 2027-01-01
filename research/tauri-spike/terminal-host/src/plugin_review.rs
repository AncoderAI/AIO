use crate::plugin_probe;
use std::{
    env, fs,
    io::{self, BufRead, Read, Write},
    sync::mpsc,
    thread,
    time::Instant,
};

pub const MODE: &str = "--aio-plugin-review-v1";
pub const CHILD: &str = "--aio-plugin-review-child-v1";
pub const INPUT: &str = "review.in";
const MAX_BYTES: usize = 65536;
const MAX_ROWS: usize = 200;
const HEX: &[u8; 16] = b"0123456789abcdef";

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid review frame")
}

fn count(field: &str) -> io::Result<u32> {
    if !field.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid());
    }
    field
        .parse::<u32>()
        .ok()
        .filter(|&n| n <= i32::MAX as u32)
        .ok_or_else(invalid)
}

fn row(line: &[u8]) -> io::Result<(u32, String)> {
    let mut fields = std::str::from_utf8(line)
        .map_err(|_| invalid())?
        .split('\t');
    let changes =
        count(fields.next().ok_or_else(invalid)?)? + count(fields.next().ok_or_else(invalid)?)?;
    let hex = fields.next().ok_or_else(invalid)?.as_bytes();
    if fields.next().is_some() || hex.is_empty() || !hex.len().is_multiple_of(2) {
        return Err(invalid());
    }
    let digit = |b: u8| match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        _ => Err(invalid()),
    };
    let mut bytes = Vec::with_capacity(hex.len() / 2);
    for pair in hex.as_chunks::<2>().0 {
        bytes.push(digit(pair[0])? * 16 + digit(pair[1])?);
    }
    if bytes.contains(&0) {
        return Err(invalid());
    }
    Ok((changes, String::from_utf8(bytes).map_err(|_| invalid())?))
}

pub struct Request {
    pub bytes: Vec<u8>,
    rows: usize,
}

impl Request {
    fn read(reader: impl BufRead, mut visit: impl FnMut(u32, &str)) -> io::Result<Self> {
        let mut reader = reader.take(MAX_BYTES as u64);
        let mut bytes = Vec::new();
        for rows in 0..=MAX_ROWS {
            let start = bytes.len();
            let n = reader.read_until(b'\n', &mut bytes)?;
            if n == 0 || bytes.last() != Some(&b'\n') {
                return Err(invalid());
            }
            if n == 1 {
                return Ok(Self { bytes, rows });
            }
            if rows == MAX_ROWS || bytes.len() == MAX_BYTES {
                return Err(invalid());
            }
            let (changes, path) = row(&bytes[start..bytes.len() - 1])?;
            visit(changes, &path);
        }
        Err(invalid())
    }

    pub fn response(&self, output: impl Read) -> io::Result<Vec<u8>> {
        let mut line = b"REVIEW ".to_vec();
        output.take(self.rows as u64 + 1).read_to_end(&mut line)?;
        let flags = &line[b"REVIEW ".len()..];
        if flags.len() != self.rows || !flags.iter().all(|b| HEX.contains(b)) {
            return Err(invalid());
        }
        line.push(b'\n');
        Ok(line)
    }
}

// Treat paths solely as metadata. Only the isolated child calls this function.
fn classify(changes: u32, path: &str) -> u8 {
    let path = path.to_ascii_lowercase();
    let mut parts = path.rsplit(['/', '\\']);
    let name = parts.next().unwrap_or_default();
    let sensitive = matches!(
        name,
        ".env"
            | ".npmrc"
            | ".pypirc"
            | "id_rsa"
            | "id_ed25519"
            | "credentials"
            | "credentials.json"
            | "secrets.json"
    ) || name.starts_with(".env.")
        || [".pem", ".key", ".p12", ".pfx"]
            .iter()
            .any(|ext| name.ends_with(ext));
    let dependency = matches!(
        name,
        "package.json"
            | "package-lock.json"
            | "npm-shrinkwrap.json"
            | "yarn.lock"
            | "pnpm-lock.yaml"
            | "bun.lock"
            | "bun.lockb"
            | "cargo.toml"
            | "cargo.lock"
            | "go.mod"
            | "go.sum"
            | "requirements.txt"
            | "pyproject.toml"
            | "pipfile"
            | "pipfile.lock"
            | "poetry.lock"
            | "uv.lock"
            | "composer.json"
            | "composer.lock"
            | "gemfile"
            | "gemfile.lock"
            | "pom.xml"
            | "build.gradle"
            | "build.gradle.kts"
    );
    let test = parts.any(|p| matches!(p, "test" | "tests" | "__tests__" | "spec" | "specs"))
        || name.starts_with("test_")
        || name.contains(".test.")
        || name.contains(".spec.")
        || name.ends_with("_test.go")
        || name.ends_with("_test.py");
    HEX[(sensitive as usize)
        | (dependency as usize) << 1
        | ((changes >= 500) as usize) << 2
        | (test as usize) << 3]
}

fn child() -> io::Result<()> {
    plugin_probe::require_container()?;
    let exe = env::current_exe()?;
    let mut reader = io::BufReader::new(fs::File::open(exe.with_file_name(INPUT))?);
    let mut flags = Vec::new();
    Request::read(&mut reader, |changes, path| {
        flags.push(classify(changes, path))
    })?;
    if !reader.fill_buf()?.is_empty() {
        return Err(invalid());
    }
    let mut out = io::stdout().lock();
    out.write_all(&flags)?;
    out.flush()
}

pub fn run(is_child: bool) -> io::Result<()> {
    if is_child {
        return child();
    }
    let deadline = Instant::now() + plugin_probe::LIMIT;
    let (send, frame) = mpsc::channel();
    let (cancel, input) = mpsc::channel();
    thread::Builder::new().spawn(move || {
        // Keep the same buffered reader so trailing data also cancels the run.
        let mut stdin = io::stdin().lock();
        let request = Request::read(&mut stdin, |_, _| {});
        let valid = request.is_ok();
        if send.send(request).is_ok() && valid {
            let _ = cancel.send(stdin.read(&mut [0]));
        }
    })?;
    let request = frame
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| io::ErrorKind::TimedOut)??;
    plugin_probe::sandbox(&input, deadline, Some(&request))
}
