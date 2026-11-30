use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;

const MAX_CONNECTIONS: usize = 32;
const TIMEOUT: Duration = Duration::from_secs(10);
const HEADER_LIMIT: u64 = 16 * 1024;
pub(crate) const CACHE_ACCESS_MARKER: &str = ".last-access";
const ORIGINS: &[&str] = &[
    "http://tauri.localhost",
    "tauri://localhost",
    #[cfg(debug_assertions)]
    "http://localhost:5173",
    #[cfg(debug_assertions)]
    "http://127.0.0.1:5173",
    #[cfg(debug_assertions)]
    "http://localhost:5180",
    #[cfg(debug_assertions)]
    "http://127.0.0.1:5180",
];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MountHandle {
    pub mount_id: String,
    pub url: String,
}

struct Mount {
    root: PathBuf,
    entry: PathBuf,
    name: String,
    folder: bool,
    cache_access: Option<(PathBuf, AtomicU64)>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Default)]
struct MountTable {
    session: u64,
    active: HashMap<String, (Arc<Mount>, usize)>,
    retired: Vec<Weak<Mount>>,
}

#[derive(Clone)]
pub struct Mounts {
    address: SocketAddr,
    token: String,
    table: Arc<Mutex<MountTable>>,
}

impl Mounts {
    pub fn mount(&self, path: &Path) -> io::Result<MountHandle> {
        self.mount_in_session(path, self.session())
    }

    pub(crate) fn session(&self) -> u64 {
        self.table.lock().unwrap().session
    }

    pub(crate) fn mount_in_session(&self, path: &Path, session: u64) -> io::Result<MountHandle> {
        self.mount_with_access(path, None, session)
    }

    pub(crate) fn mount_cached(
        &self,
        path: &Path,
        version: &Path,
        session: u64,
    ) -> io::Result<MountHandle> {
        self.mount_with_access(path, Some(version.join(CACHE_ACCESS_MARKER)), session)
    }

    fn mount_with_access(
        &self,
        path: &Path,
        marker: Option<PathBuf>,
        session: u64,
    ) -> io::Result<MountHandle> {
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| valid_component(name))
            .ok_or_else(|| io::Error::other("Invalid asset filename"))?;
        let entry = fs::canonicalize(path)?;
        let folder = matches!(
            name.to_ascii_lowercase().as_str(),
            "tileset.json" | "lod-meta.json" | "meta.json"
        );
        let root = fs::canonicalize(
            path.parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?;
        if !entry.starts_with(&root) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Asset is outside its mount directory",
            ));
        }
        let mut table = self.table.lock().unwrap();
        if table.session != session {
            return Err(io::Error::other("The asset session has ended"));
        }
        if !entry.is_file() {
            return Err(io::Error::other("The selected asset is not a file"));
        }
        let id = if let Some((id, (_, count))) = table.active.iter_mut().find(|(_, (mount, _))| {
            mount.entry == entry && mount.root == root && mount.name == name
        }) {
            *count += 1;
            id.clone()
        } else {
            let id = random_id()?;
            table.active.insert(
                id.clone(),
                (
                    Arc::new(Mount {
                        root,
                        entry,
                        name: name.into(),
                        folder,
                        cache_access: marker.map(|path| (path, AtomicU64::new(now_ms()))),
                    }),
                    1,
                ),
            );
            id
        };
        Ok(MountHandle {
            url: format!(
                "http://{}/m/{}/{}/{}",
                self.address,
                self.token,
                id,
                encode_segment(name)
            ),
            mount_id: id,
        })
    }

    pub fn release(&self, id: &str) {
        let mut table = self.table.lock().unwrap();
        let Some((_, count)) = table.active.get_mut(id) else {
            return;
        };
        *count -= 1;
        if *count == 0 {
            let (mount, _) = table.active.remove(id).unwrap();
            table.retired.retain(|mount| mount.strong_count() != 0);
            Self::retire(&mut table, &mount);
        }
    }

    pub fn release_session(&self) {
        let mut table = self.table.lock().unwrap();
        table.session += 1;
        table.retired.retain(|mount| mount.strong_count() != 0);
        for (mount, _) in std::mem::take(&mut table.active).into_values() {
            Self::retire(&mut table, &mount);
        }
    }

    fn retire(table: &mut MountTable, mount: &Arc<Mount>) {
        if let Some((marker, last_used)) = &mount.cache_access
            && let Ok(file) = File::create(marker)
        {
            let _ = file.set_modified(
                UNIX_EPOCH + Duration::from_millis(last_used.load(Ordering::Relaxed)),
            );
        }
        if Arc::strong_count(mount) > 1 {
            table.retired.push(Arc::downgrade(mount));
        }
    }

    // Rename under the lock so a new request cannot lease the evicted version.
    // Requests keep their lease through the response body.
    pub(crate) fn evict_if_unmounted(&self, path: &Path) -> io::Result<bool> {
        let tombstone = path.with_file_name(format!(".partial-evicted-{}", random_id()?));
        let mut table = self.table.lock().unwrap();
        table.retired.retain(|mount| mount.strong_count() != 0);
        if table
            .active
            .values()
            .any(|(mount, _)| mount.entry.starts_with(path))
            || table
                .retired
                .iter()
                .filter_map(Weak::upgrade)
                .any(|mount| mount.entry.starts_with(path))
        {
            return Ok(false);
        }
        fs::rename(path, &tombstone)?;
        drop(table);
        fs::remove_dir_all(tombstone)?;
        Ok(true)
    }

    fn resolve(&self, target: &str) -> Result<(Arc<Mount>, PathBuf), u16> {
        let path = target.split('?').next().unwrap_or_default();
        let mut parts = path.splitn(5, '/');
        if parts.next() != Some("")
            || parts.next() != Some("m")
            || parts.next() != Some(&self.token)
        {
            return Err(403);
        }
        let id = parts.next().ok_or(403u16)?;
        let path = parts
            .next()
            .ok_or(403u16)?
            .split('/')
            .map(decode_segment)
            .collect::<Result<Vec<_>, _>>()?;
        let mount = self
            .table
            .lock()
            .unwrap()
            .active
            .get(id)
            .map(|(mount, _)| Arc::clone(mount))
            .ok_or(404u16)?;
        let candidate = if mount.folder {
            if path.iter().any(|segment| segment.starts_with('.')) {
                return Err(403);
            }
            let candidate = path
                .iter()
                .fold(mount.root.clone(), |path, part| path.join(part));
            if asset_mime(&candidate).is_none() {
                return Err(403);
            }
            candidate
        } else if path.len() == 1 && path[0] == mount.name {
            mount.entry.clone()
        } else {
            return Err(403);
        };
        let canonical = fs::canonicalize(candidate).map_err(|_| 404u16)?;
        if !canonical.starts_with(&mount.root) || (!mount.folder && canonical != mount.entry) {
            return Err(403);
        }
        if mount.folder
            && (asset_mime(&canonical).is_none()
                || canonical
                    .strip_prefix(&mount.root)
                    .unwrap()
                    .components()
                    .any(|segment| segment.as_os_str().to_string_lossy().starts_with('.')))
        {
            return Err(403);
        }
        if !canonical.is_file() {
            return Err(404);
        }
        if let Some((_, last_used)) = &mount.cache_access {
            last_used.fetch_max(now_ms(), Ordering::Relaxed);
        }
        Ok((mount, canonical))
    }
}

pub(crate) fn random_id() -> io::Result<String> {
    use std::fmt::Write as _;
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| io::Error::other(error.to_string()))?;
    let mut id = String::with_capacity(32);
    for byte in bytes {
        write!(id, "{byte:02x}").unwrap();
    }
    Ok(id)
}

fn valid_component(segment: &str) -> bool {
    if segment.is_empty()
        || matches!(segment, "." | "..")
        || segment.ends_with(['.', ' '])
        || segment
            .chars()
            .any(|c| c.is_control() || "/\\:<>\"|?*".contains(c))
    {
        return false;
    }
    let stem = segment
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    !matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) && !["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2"
                    | "3"
                    | "4"
                    | "5"
                    | "6"
                    | "7"
                    | "8"
                    | "9"
                    | "\u{b9}"
                    | "\u{b2}"
                    | "\u{b3}"
            )
        })
    })
}

fn decode_segment(segment: &str) -> Result<String, u16> {
    let mut bytes = Vec::with_capacity(segment.len());
    let mut raw = segment.bytes();
    while let Some(byte) = raw.next() {
        bytes.push(if byte == b'%' {
            let high = raw
                .next()
                .and_then(|byte| (byte as char).to_digit(16))
                .ok_or(403u16)?;
            let low = raw
                .next()
                .and_then(|byte| (byte as char).to_digit(16))
                .ok_or(403u16)?;
            (high * 16 + low) as u8
        } else {
            byte
        });
    }
    let segment = String::from_utf8(bytes).map_err(|_| 403u16)?;
    if valid_component(&segment) {
        Ok(segment)
    } else {
        Err(403)
    }
}

fn encode_segment(segment: &str) -> String {
    use std::fmt::Write as _;
    let mut encoded = String::new();
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            encoded.push(byte as char);
        } else {
            write!(encoded, "%{byte:02X}").unwrap();
        }
    }
    encoded
}

pub struct Server {
    mounts: Mounts,
    stopping: Arc<AtomicBool>,
    accept: Option<JoinHandle<()>>,
}

impl Server {
    pub fn start() -> io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let mounts = Mounts {
            address: listener.local_addr()?,
            token: random_id()?,
            table: Arc::default(),
        };
        let stopping = Arc::new(AtomicBool::new(false));
        let accept = {
            let mounts = mounts.clone();
            let stopping = Arc::clone(&stopping);
            thread::Builder::new()
                .name("asset-http".into())
                .spawn(move || listen(listener, mounts, stopping))?
        };
        Ok(Self {
            mounts,
            stopping,
            accept: Some(accept),
        })
    }

    pub fn mounts(&self) -> Mounts {
        self.mounts.clone()
    }

    pub fn shutdown(&mut self) {
        if let Some(accept) = self.accept.take() {
            self.stopping.store(true, Ordering::Release);
            let _ = TcpStream::connect(self.mounts.address);
            let _ = accept.join();
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn listen(listener: TcpListener, mounts: Mounts, stopping: Arc<AtomicBool>) {
    let mut workers: Vec<(TcpStream, JoinHandle<()>)> = Vec::new();
    for stream in listener.incoming() {
        if stopping.load(Ordering::Acquire) {
            break;
        }
        let Ok(stream) = stream else {
            thread::sleep(Duration::from_millis(10));
            continue;
        };
        let mut index = 0;
        while index < workers.len() {
            if workers[index].1.is_finished() {
                let (_, handle) = workers.swap_remove(index);
                let _ = handle.join();
            } else {
                index += 1;
            }
        }
        if workers.len() >= MAX_CONNECTIONS {
            let _ = stream.set_write_timeout(Some(Duration::from_millis(10)));
            let _ = respond(&mut &stream, 503, None, true, &[]);
            let _ = stream.shutdown(Shutdown::Write);
            continue;
        }
        if stream.set_read_timeout(Some(TIMEOUT)).is_err()
            || stream.set_write_timeout(Some(TIMEOUT)).is_err()
        {
            continue;
        }
        let Ok(socket) = stream.try_clone() else {
            continue;
        };
        let mounts = mounts.clone();
        if let Ok(handle) = thread::Builder::new()
            .name("asset-http-client".into())
            .spawn(move || {
                let _ = serve(&stream, &mounts);
                let _ = stream.shutdown(Shutdown::Both);
            })
        {
            workers.push((socket, handle));
        }
    }
    for (socket, _) in &workers {
        let _ = socket.shutdown(Shutdown::Both);
    }
    for (_, handle) in workers {
        let _ = handle.join();
    }
}

fn serve(stream: &TcpStream, mounts: &Mounts) -> io::Result<()> {
    let expected_host = mounts.address.to_string();
    let mut conn = BufReader::new(stream);
    loop {
        let mut headers = Vec::new();
        let mut limited = (&mut conn).take(HEADER_LIMIT);
        loop {
            let start = headers.len();
            if limited.read_until(b'\n', &mut headers)? == 0 {
                return Ok(());
            }
            if &headers[start..] == b"\r\n" || limited.limit() == 0 {
                break;
            }
        }
        let mut close = true;
        let stream = conn.get_mut();
        if let Some(request) = Request::parse(&headers) {
            close = request.close;
            if request.host != Some(expected_host.as_str())
                || request
                    .origin
                    .is_some_and(|origin| !ORIGINS.contains(&origin))
            {
                respond(stream, 403, None, true, &[])?;
                break;
            }
            handle(stream, mounts, request)?;
        } else {
            respond(stream, 400, None, true, &[])?;
        }
        if close {
            break;
        }
    }
    Ok(())
}

struct Request<'a> {
    method: &'a str,
    target: &'a str,
    host: Option<&'a str>,
    origin: Option<&'a str>,
    range: Option<&'a str>,
    close: bool,
}

impl<'a> Request<'a> {
    fn parse(bytes: &'a [u8]) -> Option<Self> {
        let mut lines = std::str::from_utf8(bytes)
            .ok()?
            .strip_suffix("\r\n\r\n")?
            .split("\r\n");
        let mut first = lines.next()?.split(' ');
        let (method, target, version) = (first.next()?, first.next()?, first.next()?);
        if first.next().is_some() || !matches!(version, "HTTP/1.1" | "HTTP/1.0") {
            return None;
        }
        let mut request = Self {
            method,
            target,
            host: None,
            origin: None,
            range: None,
            close: version == "HTTP/1.0",
        };
        let mut repeated_range = false;
        for line in lines {
            let (name, value) = line.split_once(':')?;
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^`_|~".contains(&b))
            {
                return None;
            }
            let value = value.trim();
            let field = if name.eq_ignore_ascii_case("host") {
                &mut request.host
            } else if name.eq_ignore_ascii_case("origin") {
                &mut request.origin
            } else if name.eq_ignore_ascii_case("range") {
                repeated_range |= request.range.replace(value).is_some();
                continue;
            } else {
                if name.eq_ignore_ascii_case("connection")
                    && value
                        .split(',')
                        .any(|v| v.trim().eq_ignore_ascii_case("close"))
                {
                    request.close = true;
                }
                // Only bodyless requests are supported.
                if name.eq_ignore_ascii_case("transfer-encoding")
                    || (name.eq_ignore_ascii_case("content-length") && value != "0")
                {
                    return None;
                }
                continue;
            };
            if field.replace(value).is_some() {
                return None;
            }
        }
        if repeated_range {
            request.range = None;
        }
        Some(request)
    }
}

fn handle(stream: &mut &TcpStream, mounts: &Mounts, request: Request<'_>) -> io::Result<()> {
    let Request {
        method,
        target,
        origin,
        range,
        close,
        ..
    } = request;
    if !matches!(method, "GET" | "HEAD" | "OPTIONS") {
        return respond(
            stream,
            405,
            origin,
            close,
            &[("Allow", "GET, HEAD, OPTIONS")],
        );
    }
    let (_lease, path) = match mounts.resolve(target) {
        Ok(asset) => asset,
        Err(code) => return respond(stream, code, origin, close, &[]),
    };
    if method == "OPTIONS" {
        return respond(
            stream,
            204,
            origin,
            close,
            &[
                ("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS"),
                ("Access-Control-Allow-Headers", "Range"),
                ("Access-Control-Allow-Private-Network", "true"),
                ("Access-Control-Max-Age", "600"),
            ],
        );
    }
    let mut file = match File::open(&path) {
        Ok(file) => file,
        Err(_) => return respond(stream, 404, origin, close, &[]),
    };
    let size = file.metadata()?.len();
    let mut headers = vec![("Accept-Ranges", "bytes"), ("Content-Type", mime(&path))];
    let content_range;
    let selected_range = if method == "GET" {
        range.and_then(|value| parse_range(value, size))
    } else {
        None
    };
    let (status, start, length) = match selected_range {
        Some(range) => match range {
            Ok((start, end)) => {
                content_range = format!("bytes {start}-{end}/{size}");
                headers.push(("Content-Range", &content_range));
                (206, start, end - start + 1)
            }
            Err(()) => {
                content_range = format!("bytes */{size}");
                headers.push(("Content-Range", &content_range));
                return respond(stream, 416, origin, close, &headers);
            }
        },
        None => (200, 0, size),
    };
    if method == "GET" {
        file.seek(SeekFrom::Start(start))?;
    }
    let length_header = length.to_string();
    headers.push(("Content-Length", &length_header));
    respond(stream, status, origin, close, &headers)?;
    if method == "GET" && io::copy(&mut file.take(length), stream)? != length {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "Asset changed during transfer",
        ));
    }
    Ok(())
}

// None means unsupported or malformed, Err means valid but unsatisfiable.
fn parse_range(value: &str, size: u64) -> Option<Result<(u64, u64), ()>> {
    let (unit, value) = value.split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let mut ranges = value
        .split(',')
        .map(str::trim)
        .filter(|range| !range.is_empty());
    let first = parse_byte_range(ranges.next()?, size)?;
    let mut satisfiable = first.is_ok();
    let mut multiple = false;
    for range in ranges {
        multiple = true;
        satisfiable |= parse_byte_range(range, size)?.is_ok();
    }
    if multiple && satisfiable {
        return None;
    }
    Some(if satisfiable { first } else { Err(()) })
}

fn parse_byte_range(value: &str, size: u64) -> Option<Result<(u64, u64), ()>> {
    let (start, end) = value.split_once('-')?;
    let number = |s: &str| {
        (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse::<u64>().unwrap_or(u64::MAX))
    };
    if start.is_empty() {
        let suffix = number(end)?;
        return Some(if suffix > 0 && size > 0 {
            Ok((size.saturating_sub(suffix), size - 1))
        } else {
            Err(())
        });
    }
    let first = number(start)?;
    let last = if end.is_empty() {
        u64::MAX
    } else {
        number(end)?
    };
    // Compare digit strings as well so two overflowing offsets retain their order.
    let significant = |value: &str| value.trim_start_matches('0').len();
    if !end.is_empty()
        && (significant(start), start.trim_start_matches('0'))
            > (significant(end), end.trim_start_matches('0'))
    {
        return None;
    }
    Some(if first < size {
        Ok((first, last.min(size - 1)))
    } else {
        Err(())
    })
}

fn respond(
    stream: &mut &TcpStream,
    status: u16,
    origin: Option<&str>,
    close: bool,
    headers: &[(&str, &str)],
) -> io::Result<()> {
    use std::fmt::Write as _;
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        416 => "Range Not Satisfiable",
        503 => "Service Unavailable",
        _ => unreachable!(),
    };
    let mut response = format!(
        "HTTP/1.1 {status} {reason}\r\nVary: Origin\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n"
    );
    if let Some(origin) = origin {
        write!(response, "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n").unwrap();
    }
    if close {
        response.push_str("Connection: close\r\n");
    }
    for (name, value) in headers {
        write!(response, "{name}: {value}\r\n").unwrap();
    }
    if status != 204 && !headers.iter().any(|(name, _)| *name == "Content-Length") {
        response.push_str("Content-Length: 0\r\n");
    }
    response.push_str("\r\n");
    stream.write_all(response.as_bytes())
}

fn mime(path: &Path) -> &'static str {
    asset_mime(path).unwrap_or("application/octet-stream")
}

fn asset_mime(path: &Path) -> Option<&'static str> {
    Some(
        match path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "json" => "application/json",
            "glb" => "model/gltf-binary",
            "gltf" => "model/gltf+json",
            "webp" => "image/webp",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "ktx2" => "image/ktx2",
            "ply" | "sog" | "laz" | "las" | "spz" | "bin" | "b3dm" => "application/octet-stream",
            _ => return None,
        },
    )
}
