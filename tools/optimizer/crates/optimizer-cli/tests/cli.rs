#![cfg(any(feature = "copc", feature = "sog", feature = "tiles"))]

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

#[cfg(feature = "sog")]
use optimizer_core::sog::{Splats, write_ply};
use serde_json::Value;

fn bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_webviewer-opt"))
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("webviewer-opt-cli-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Minimal LAS 1.4 PDRF 7 file with `n` points on a spiral.
#[cfg(feature = "copc")]
fn las(n: usize) -> Vec<u8> {
    let mut h = vec![0u8; 375];
    h[0..4].copy_from_slice(b"LASF");
    h[24] = 1;
    h[25] = 4;
    h[94..96].copy_from_slice(&375u16.to_le_bytes());
    h[96..100].copy_from_slice(&375u32.to_le_bytes());
    h[104] = 7;
    h[105..107].copy_from_slice(&36u16.to_le_bytes());
    for (i, v) in [0.001f64, 0.001, 0.001, 0.0, 0.0, 0.0].iter().enumerate() {
        h[131 + 8 * i..139 + 8 * i].copy_from_slice(&v.to_le_bytes());
    }
    h[247..255].copy_from_slice(&(n as u64).to_le_bytes());
    for i in 0..n {
        let t = i as f64 * 0.01;
        let mut r = [0u8; 36];
        r[0..4].copy_from_slice(&((t.cos() * t * 1000.0) as i32).to_le_bytes());
        r[4..8].copy_from_slice(&((t.sin() * t * 1000.0) as i32).to_le_bytes());
        r[8..12].copy_from_slice(&((i % 977) as i32).to_le_bytes());
        r[14] = 0x11;
        r[30..36].copy_from_slice(&[(i % 256) as u8, 0, 10, 0, 200, 0]);
        h.extend_from_slice(&r);
    }
    h
}

#[cfg(feature = "sog")]
fn ply(n: usize) -> Vec<u8> {
    let mut s = Splats::default();
    for i in 0..n {
        let f = i as f32;
        s.position.push([f.sin() * 5.0, f.cos() * 5.0, f * 0.001]);
        s.scale.push([-3.0, -3.5, -4.0]);
        s.rotation.push([1.0, 0.1, 0.0, 0.0]);
        s.dc.push([0.2, -0.1, 0.4]);
        s.opacity.push(1.5);
    }
    write_ply(&s)
}

fn json(output: &Output) -> Value {
    let stdout = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str(stdout.trim()).unwrap_or_else(|e| panic!("stdout is not JSON ({e}): {stdout}"))
}

fn run(args: &[&str], dir: &Path) -> Output {
    bin().args(args).current_dir(dir).output().unwrap()
}

#[test]
#[cfg(feature = "copc")]
fn copc_reports_json_and_streams_ndjson_progress() {
    let dir = scratch("copc");
    std::fs::write(dir.join("in.las"), las(30_000)).unwrap();
    let output = run(&["copc", "in.las", "-o", "out.copc.laz", "--progress", "json", "--leaf-points", "2000"], &dir);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let report = json(&output);
    assert_eq!(report["type"], "report");
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["pipeline"], "copc");
    assert_eq!(report["items"], 30_000);
    assert!(report["outputBytes"].as_u64().unwrap() > 0);
    let events: Vec<Value> = String::from_utf8_lossy(&output.stderr)
        .lines()
        .map(|line| serde_json::from_str(line).unwrap_or_else(|e| panic!("bad NDJSON line {line}: {e}")))
        .collect();
    assert!(!events.is_empty());
    for event in &events {
        assert_eq!(event["type"], "progress");
        assert_eq!(event["schemaVersion"], 1);
        assert!(
            ["read", "normalize", "index", "simplify", "encode", "write", "finalize", "done"]
                .contains(&event["stage"].as_str().unwrap())
        );
        assert!(event.get("done").is_some() && event.get("total").is_some() && event.get("fraction").is_some());
    }
    assert_eq!(events.last().unwrap()["stage"], "done");
    // Existing output without --force: exit code 3 and an error document.
    let again = run(&["copc", "in.las", "-o", "out.copc.laz"], &dir);
    assert_eq!(again.status.code(), Some(3));
    assert_eq!(json(&again)["code"], "output_exists");
    let forced = run(&["copc", "in.las", "-o", "out.copc.laz", "--force", "--max-points", "200000001", "--json"], &dir);
    assert!(forced.status.success());
    assert_eq!(json(&forced)["details"]["mode"], "in-memory");
    let inspect = run(&["inspect", "out.copc.laz"], &dir);
    let summary = json(&inspect);
    assert_eq!(summary["kind"], "copc");
    assert_eq!(summary["summary"]["countsMatch"], true);
    assert_eq!(summary["summary"]["pointFormat"], 7);
    let header = json(&run(&["inspect", "--header-only", "out.copc.laz"], &dir));
    assert_eq!(header["summary"]["format"], "copc");
    assert_eq!(header["summary"]["pointCount"], json(&forced)["items"]);
    let bytes_a = std::fs::read(dir.join("out.copc.laz")).unwrap();
    run(&["copc", "in.las", "-o", "out.copc.laz", "--force"], &dir);
    assert!(bytes_a == std::fs::read(dir.join("out.copc.laz")).unwrap(), "deterministic CLI output");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
#[cfg(feature = "copc")]
fn inspect_follows_child_hierarchy_pages() {
    let dir = scratch("multipage");
    std::fs::write(dir.join("in.las"), las(45_000)).unwrap();
    let result = run(
        &[
            "copc",
            "in.las",
            "-o",
            "out.copc.laz",
            "--hierarchy-page-limit",
            "8",
            "--leaf-points",
            "25",
            "--memory-budget-mb",
            "768",
            "--temp-dir",
            "scratch",
            "--json",
        ],
        &dir,
    );
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    let bytes = std::fs::read(dir.join("out.copc.laz")).unwrap();
    let read_u64 = |at| u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap());
    assert!(read_u64(477) < read_u64(read_u64(235) as usize + 20), "expected more than one page");
    let info = run(&["inspect", "out.copc.laz"], &dir);
    assert!(info.status.success(), "{}", String::from_utf8_lossy(&info.stderr));
    let summary = &json(&info)["summary"];
    assert_eq!(summary["entries"], json(&result)["nodes"]);
    assert_eq!(summary["countsMatch"], true);
    assert_eq!(summary["decodedPoints"], 45_000);
    let small = run(&["copc", "in.las", "-o", "too-small.copc.laz", "--memory-budget-mb", "767"], &dir);
    assert_eq!(small.status.code(), Some(2));
    assert!(!dir.join("too-small.copc.laz").exists());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
#[cfg(feature = "sog")]
fn cancellation_exits_130_and_removes_partial_outputs() {
    let dir = scratch("cancel");
    std::fs::write(dir.join("in.ply"), ply(20_000)).unwrap();
    let output = bin()
        .args(["sog", "in.ply", "-o", "out", "--mode", "streamed", "--min-node-splats", "64"])
        .env("WEBVIEWER_OPT_CANCEL_AFTER_MS", "0")
        .current_dir(&dir)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(130), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(json(&output)["code"], "cancelled");
    let names: Vec<String> =
        std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(names, vec!["in.ply".to_string()], "no partial output left");
    // With --progress json, stderr stays pure NDJSON and ends with a structured cancelled event.
    let output = bin()
        .args(["sog", "in.ply", "-o", "out", "--mode", "streamed", "--progress", "json"])
        .env("WEBVIEWER_OPT_CANCEL_AFTER_MS", "0")
        .current_dir(&dir)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(130));
    let events: Vec<Value> = String::from_utf8_lossy(&output.stderr)
        .lines()
        .map(|line| serde_json::from_str(line).unwrap_or_else(|e| panic!("non-JSON stderr line {line}: {e}")))
        .collect();
    let last = events.last().expect("a final event");
    assert_eq!(last["type"], "cancelled");
    assert_eq!(last["code"], "cancelled");
    assert_eq!(last["schemaVersion"], 1);
    let failed = run(&["sog", "missing.ply", "-o", "x.sog", "--progress", "json"], &dir);
    assert_eq!(failed.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&failed.stderr);
    let last: Value = serde_json::from_str(stderr.lines().last().unwrap()).unwrap();
    assert_eq!(last["type"], "error");
    assert_eq!(last["code"], "io");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
#[cfg(all(feature = "copc", feature = "sog", feature = "tiles"))]
fn sog_auto_inspect_and_errors() {
    let dir = scratch("sog");
    std::fs::write(dir.join("in.ply"), ply(2_000)).unwrap();
    let bundle = run(&["auto", "in.ply", "-o", "scene.sog"], &dir);
    assert!(bundle.status.success(), "{}", String::from_utf8_lossy(&bundle.stderr));
    assert_eq!(json(&bundle)["details"]["mode"], "bundle");
    let inspect = json(&run(&["inspect", "scene.sog"], &dir));
    assert_eq!(inspect["summary"]["version"], 2);
    assert_eq!(inspect["summary"]["count"], 2_000);
    let header = json(&run(&["inspect", "--header-only", "scene.sog"], &dir));
    assert_eq!(header["summary"]["splatCount"], 2_000);
    for args in [&["inspect", "in.ply"][..], &["inspect", "--header-only", "in.ply"][..]] {
        let header = json(&run(args, &dir));
        assert_eq!(header["summary"]["vertexCount"], 2_000);
        assert_eq!(header["summary"]["splatCount"], 2_000);
        assert_eq!(header["summary"]["splats"], 2_000);
        assert_eq!(header["summary"]["shBands"], 0);
        assert_eq!(header["summary"]["countSource"], "header");
        assert_eq!(header["summary"].get("droppedNonFinite"), Some(&Value::Null));
    }
    let streamed = run(&["sog", "in.ply", "-o", "streamed", "--mode", "streamed", "--min-node-splats", "100"], &dir);
    assert!(streamed.status.success());
    let inspect = json(&run(&["inspect", "streamed"], &dir));
    assert_eq!(inspect["kind"], "streamed-sog");
    assert_eq!(inspect["summary"]["hierarchical"], true);
    let header = json(&run(&["inspect", "--header-only", "streamed"], &dir));
    assert_eq!(header["summary"]["format"], "streamed-sog");
    assert_eq!(header["summary"]["splatCount"], 2_000);
    std::fs::write(dir.join("bad.txt"), b"hello").unwrap();
    let unknown = run(&["auto", "bad.txt", "-o", "x"], &dir);
    assert_eq!(unknown.status.code(), Some(2));
    assert_eq!(json(&unknown)["code"], "unsupported_input");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
#[cfg(feature = "sog")]
fn ply_inspect_reports_declared_sh_bands_without_decoding_vertices() {
    let dir = scratch("inspect-ply");
    let splats = Splats {
        coefficients: 3,
        position: vec![[f32::NAN, 0.0, 0.0]],
        scale: vec![[-3.0; 3]],
        rotation: vec![[1.0, 0.0, 0.0, 0.0]],
        dc: vec![[0.0; 3]],
        opacity: vec![1.0],
        rest: vec![0.0; 9],
    };
    std::fs::write(dir.join("sh.ply"), write_ply(&splats)).unwrap();
    let sh = json(&run(&["inspect", "sh.ply"], &dir));
    assert_eq!(sh["summary"]["splats"], 1);
    assert_eq!(sh["summary"]["shBands"], 1);
    std::fs::write(
        dir.join("ascii.ply"),
        "ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n",
    )
    .unwrap();
    let ascii = json(&run(&["inspect", "ascii.ply"], &dir));
    assert_eq!(ascii["summary"]["vertexCount"], 1);
    assert_eq!(ascii["summary"].get("shBands"), Some(&Value::Null));
    assert_eq!(ascii["summary"].get("splatCount"), Some(&Value::Null));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn conversions_reject_overlapping_paths_before_staging() {
    let dir = scratch("overlap");
    std::fs::create_dir(dir.join("Source")).unwrap();
    std::fs::create_dir(dir.join("Source/Sub")).unwrap();
    std::fs::create_dir(dir.join("Cache")).unwrap();
    std::fs::create_dir(dir.join("Cache/v1.partial-desktop")).unwrap();
    let pipelines = [
        #[cfg(feature = "sog")]
        ("sog", "source.ply", ply(32), vec!["--mode", "bundle"]),
        #[cfg(feature = "sog")]
        ("sog", "streamed.ply", ply(32), vec!["--mode", "streamed"]),
        #[cfg(feature = "copc")]
        ("copc", "source.las", las(32), vec!["--hierarchy-page-limit", "8"]),
        #[cfg(feature = "tiles")]
        ("tiles", "source.glb", b"input must not be opened".to_vec(), vec![]),
    ];
    for (pipeline, name, bytes, options) in pipelines {
        let input = format!("Source/{name}");
        std::fs::write(dir.join(&input), &bytes).unwrap();
        let check = |output, temp_dir| {
            let mut args = vec![pipeline, input.as_str(), "-o", output, "--force"];
            args.extend_from_slice(&options);
            if let Some(temp_dir) = temp_dir {
                args.extend(["--temp-dir", temp_dir]);
            }
            run(&args, &dir)
        };
        let alias = format!("Source/Sub/../{name}");
        let mut outputs = vec![input.as_str(), "Source", "Source/Sub/..", ".", "Source/.", alias.as_str()];
        let mixed_case = format!("source/Sub/../{}", name.to_uppercase());
        if cfg!(windows) {
            outputs.push(&mixed_case);
        }
        for output in outputs {
            let result = check(output, None);
            assert_eq!(json(&result)["code"], "invalid_input", "{pipeline}: {output}");
        }
        if pipeline == "copc" || name == "streamed.ply" {
            let output = "Cache/v1.partial-desktop/optimized";
            for temp_dir in [output, "Cache/v1.partial-desktop/optimized/sub", "Cache/v1.partial-desktop/Missing/../optimized"] {
                assert_eq!(json(&check(output, Some(temp_dir)))["code"], "invalid_input", "{pipeline}: {temp_dir}");
            }
            if cfg!(any(windows, target_os = "macos")) {
                let temp_dir = "Cache/v1.partial-desktop/OpTiMiZeD/Sub";
                assert_eq!(json(&check(output, Some(temp_dir)))["code"], "invalid_input", "{pipeline}: {temp_dir}");
            }
            for ancestor in ["Cache", "Cache/v1.partial-desktop"] {
                let result = check(output, Some(ancestor));
                assert!(result.status.success(), "{pipeline}: {}", String::from_utf8_lossy(&result.stdout));
            }
            let output = dir.join(output);
            if output.is_dir() {
                std::fs::remove_dir_all(output).unwrap();
            } else {
                std::fs::remove_file(output).unwrap();
            }
        }
        assert_eq!(std::fs::read(dir.join(&input)).unwrap(), bytes);
    }
    for folder in ["", "Source", "Source/Sub", "Cache", "Cache/v1.partial-desktop"] {
        for entry in std::fs::read_dir(dir.join(folder)).unwrap() {
            let name = entry.unwrap().file_name();
            let name = name.to_str().unwrap();
            assert!(name == "v1.partial-desktop" || !name.contains(".partial-"), "{name}");
            assert!(!name.contains(".scratch-"), "{name}");
        }
    }
    assert_eq!(std::fs::read_dir(dir.join("Cache/v1.partial-desktop")).unwrap().count(), 0);
    std::fs::remove_dir_all(dir).unwrap();
}
