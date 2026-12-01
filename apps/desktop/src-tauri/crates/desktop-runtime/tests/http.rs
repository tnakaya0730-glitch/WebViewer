use desktop_runtime::server::{MountHandle, Server};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    sync::Barrier,
    thread,
    time::{Duration, Instant},
};

fn endpoint(handle: &MountHandle) -> (&str, &str) {
    let (host, path) = handle
        .url
        .strip_prefix("http://")
        .unwrap()
        .split_once('/')
        .unwrap();
    (host, path)
}

fn client(host: &str) -> BufReader<TcpStream> {
    let stream = TcpStream::connect(host).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    BufReader::new(stream)
}

fn request(
    client: &mut BufReader<TcpStream>,
    method: &str,
    target: &str,
    host: &str,
    headers: &str,
) -> (String, Vec<u8>) {
    write!(
        client.get_mut(),
        "{method} /{target} HTTP/1.1\r\nHost: {host}\r\n{headers}\r\n"
    )
    .unwrap();
    let mut response = String::new();
    loop {
        let mut line = String::new();
        assert_ne!(client.read_line(&mut line).unwrap(), 0);
        response.push_str(&line);
        if line == "\r\n" {
            break;
        }
    }
    let len = response
        .lines()
        .find_map(|line| line.strip_prefix("Content-Length: "))
        .map_or(0, |value| value.parse().unwrap());
    let mut body = vec![0; if method == "HEAD" { 0 } else { len }];
    client.read_exact(&mut body).unwrap();
    (response, body)
}

#[test]
fn six_connections_stream_concurrent_keep_alive_ranges() {
    let scratch = tempfile::tempdir().unwrap();
    let file = scratch.path().join("cloud #1.laz");
    let content: Vec<_> = (0..128).collect();
    fs::write(&file, &content).unwrap();
    let mut server = Server::start().unwrap();
    let handle = server.mounts().mount(&file).unwrap();
    let (host, path) = endpoint(&handle);
    assert_eq!(path.split('/').nth(1).unwrap().len(), 32);
    assert!(path.ends_with("cloud%20%231.laz"));
    let barrier = Barrier::new(6);
    thread::scope(|scope| {
        for index in 0..6 {
            let barrier = &barrier;
            let content = &content;
            scope.spawn(move || {
                let mut conn = client(host);
                // Each initial request must complete while all six connections remain open.
                barrier.wait();
                for offset in [index * 7, index * 7 + 50] {
                    let headers = format!(
                        "Range: bytes={offset}-{}\r\nOrigin: http://tauri.localhost\r\n",
                        offset + 6
                    );
                    let (response, data) = request(&mut conn, "GET", path, host, &headers);
                    assert!(
                        response.starts_with("HTTP/1.1 206")
                            && response.contains("Accept-Ranges: bytes\r\n")
                    );
                    assert!(response.contains(&format!(
                        "Content-Range: bytes {offset}-{}/128\r\n",
                        offset + 6
                    )));
                    assert_eq!(data, content[offset..offset + 7]);
                }
            });
        }
    });
    let idle = client(host);
    let started = Instant::now();
    server.shutdown();
    assert!(started.elapsed() < Duration::from_secs(3));
    drop(idle);
}

#[test]
fn validates_host_origin_range_mount_scope_and_windows_paths() {
    let scratch = tempfile::tempdir().unwrap();
    fs::write(scratch.path().join("tileset.json"), "{}").unwrap();
    fs::write(scratch.path().join("tile.glb"), "abcd").unwrap();
    fs::write(scratch.path().join(".hidden.glb"), "hidden").unwrap();
    fs::write(scratch.path().join("secrets.txt"), "hidden").unwrap();
    let server = Server::start().unwrap();
    let mounts = server.mounts();
    let handle = mounts.mount(&scratch.path().join("tileset.json")).unwrap();
    let (host, target) = endpoint(&handle);
    let root = target.rsplit_once('/').unwrap().0;
    let url = format!("{root}/tile.glb");
    let mut conn = client(host);
    let (response, body) = request(
        &mut conn,
        "OPTIONS",
        &url,
        host,
        "Origin: tauri://localhost\r\n",
    );
    assert!(response.starts_with("HTTP/1.1 204") && body.is_empty());
    for required in [
        "Access-Control-Allow-Origin: tauri://localhost",
        "Vary: Origin",
        "Access-Control-Allow-Headers: Range",
        "Access-Control-Allow-Private-Network: true",
        "Access-Control-Max-Age: 600",
        "Cache-Control: no-store",
        "X-Content-Type-Options: nosniff",
        "Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges",
    ] {
        assert!(response.contains(required), "{response}");
    }
    let (headers, body) = request(&mut conn, "GET", &url, host, "Range: bytes=-2\r\n");
    assert!(headers.starts_with("HTTP/1.1 206") && headers.contains("Content-Range: bytes 2-3/4"));
    assert!(
        headers.contains("Content-Length: 2")
            && headers.contains("Content-Type: model/gltf-binary")
            && body == b"cd"
    );
    let (headers, body) = request(&mut conn, "HEAD", &url, host, "Range: bytes=-2\r\n");
    assert!(
        headers.starts_with("HTTP/1.1 200")
            && headers.contains("Content-Length: 4")
            && body.is_empty()
    );
    for invalid in [
        "bytes=4-",
        "bytes=-0",
        "bytes=9999999999999999999999999-",
        "bytes=4-, 9-",
        "bytes=x,5-3",
    ] {
        let (headers, _) = request(
            &mut conn,
            "GET",
            &url,
            host,
            &format!("Range: {invalid}\r\n"),
        );
        assert!(
            headers.starts_with("HTTP/1.1 416") && headers.contains("Content-Range: bytes */4")
        );
    }
    for ranges in [
        "bytes=0-0,2-2",
        "bytes=9-,0-0",
        "bytes=0-0,5-3",
        "bytes=0-0,x",
        "bytes=x,0-0",
        "bytes=0-0\r\nRange: bytes=2-2",
    ] {
        let (headers, body) = request(
            &mut conn,
            "GET",
            &url,
            host,
            &format!("Range: {ranges}\r\n"),
        );
        assert!(
            headers.starts_with("HTTP/1.1 206") && headers.contains("Content-Range: bytes 0-0/4")
        );
        assert_eq!(body, b"a");
    }
    for ignored in ["other=0-1", "bytes=abc-", "bytes=3-2", "bytes=-"] {
        let (headers, body) = request(
            &mut conn,
            "GET",
            &url,
            host,
            &format!("Range: {ignored}\r\n"),
        );
        assert!(
            headers.starts_with("HTTP/1.1 200") && body == b"abcd",
            "{headers}"
        );
    }
    for forbidden in [
        ".",
        "%2e%2e/tile.glb",
        "bad%2fslash",
        "bad%5cslash",
        "bad%3astream",
        "bad%00null",
        "tile.glb.",
        "tile.glb%20",
        "AUX.jpg",
        "CoM1",
        "LPT%C2%B2.json",
        "bad%xx",
        "%2ehidden.glb",
        "secrets.txt",
    ] {
        let (headers, _) = request(&mut conn, "GET", &format!("{root}/{forbidden}"), host, "");
        assert!(
            headers.starts_with("HTTP/1.1 403"),
            "{forbidden}: {headers}"
        );
    }
    for (bad_host, origin) in [
        ("localhost:5173", ""),
        (host, "Origin: https://untrusted.example\r\n"),
    ] {
        let (headers, _) = request(&mut client(host), "GET", &url, bad_host, origin);
        assert!(
            headers.starts_with("HTTP/1.1 403") && !headers.contains("Access-Control-Allow-Origin")
        );
    }
    let file = scratch.path().join("tile.glb");
    let file_mount = mounts.mount(&file).unwrap();
    let (_, tile) = endpoint(&file_mount);
    let file_root = tile.rsplit_once('/').unwrap().0;
    let (headers, _) = request(
        &mut conn,
        "GET",
        &format!("{file_root}/tileset.json"),
        host,
        "",
    );
    assert!(headers.starts_with("HTTP/1.1 403"));
    let second_ref = mounts.mount(&file).unwrap();
    assert_eq!(file_mount.mount_id, second_ref.mount_id);
    mounts.release(&file_mount.mount_id);
    assert_eq!(request(&mut conn, "GET", tile, host, "").1, b"abcd");
    mounts.release(&second_ref.mount_id);
    let (headers, _) = request(&mut conn, "GET", tile, host, "Connection: close\r\n");
    assert!(headers.starts_with("HTTP/1.1 404"));
    assert_eq!(conn.read(&mut [0]).unwrap(), 0);
    mounts.release_session();
    assert!(
        request(&mut client(host), "GET", &url, host, "")
            .0
            .starts_with("HTTP/1.1 404")
    );
}

#[test]
fn excess_connections_receive_service_unavailable() {
    let scratch = tempfile::tempdir().unwrap();
    let path = scratch.path().join("tile.glb");
    fs::write(&path, "tile").unwrap();
    let server = Server::start().unwrap();
    let handle = server.mounts().mount(&path).unwrap();
    let (host, target) = endpoint(&handle);
    let mut active = Vec::new();
    for _ in 0..32 {
        let mut conn = client(host);
        assert!(
            request(&mut conn, "HEAD", target, host, "")
                .0
                .starts_with("HTTP/1.1 200")
        );
        active.push(conn);
    }
    let mut rejected = client(host);
    let mut response = String::new();
    rejected.read_to_string(&mut response).unwrap();
    assert!(
        response.starts_with("HTTP/1.1 503") && response.contains("Connection: close\r\n"),
        "{response}"
    );
}
