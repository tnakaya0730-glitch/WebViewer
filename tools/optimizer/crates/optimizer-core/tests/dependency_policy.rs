//! Enforces the pure-Rust dependency policy (docs/phase-2b-contract.md section 1) without
//! cargo-deny: `cargo metadata --locked` must show no `cc`, `cmake`, `pkg-config`, `bindgen`
//! or `*-sys` crates, every third-party license expression must be satisfiable with the
//! `deny.toml` allow list, and the contract's versions stay pinned.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;

const FORBIDDEN: [&str; 7] = ["cc", "cmake", "pkg-config", "bindgen", "vcpkg", "zip", "meshopt"];
/// The allow list the contract mandates; `deny.toml` must list exactly these.
const ALLOWED: [&str; 7] = ["MIT", "Apache-2.0", "BSD-3-Clause", "ISC", "Zlib", "Unicode-3.0", "Unlicense"];

fn workspace() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Third-party packages from `cargo metadata --format-version 1 --locked`: (name, version, license).
fn metadata_packages() -> Vec<(String, String, Option<String>)> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let output = Command::new(cargo)
        .args(["metadata", "--format-version", "1", "--locked", "--manifest-path"])
        .arg(workspace().join("Cargo.toml"))
        .output()
        .expect("cargo metadata runs");
    assert!(output.status.success(), "cargo metadata --locked failed: {}", String::from_utf8_lossy(&output.stderr));
    let doc: Value = serde_json::from_slice(&output.stdout).expect("cargo metadata JSON");
    doc["packages"]
        .as_array()
        .expect("packages")
        .iter()
        .filter(|p| !p["source"].is_null()) // workspace members have no source
        .map(|p| {
            (
                p["name"].as_str().unwrap().to_string(),
                p["version"].as_str().unwrap().to_string(),
                p["license"].as_str().map(str::to_string),
            )
        })
        .collect()
}

/// `[licenses] allow = [...]` from deny.toml.
fn deny_allow_list() -> BTreeSet<String> {
    let text = std::fs::read_to_string(workspace().join("deny.toml")).unwrap();
    let mut in_licenses = false;
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            in_licenses = line == "[licenses]";
        } else if in_licenses && let Some(list) = line.strip_prefix("allow = [") {
            let list = list.strip_suffix(']').expect("single-line allow list");
            return list.split(',').map(|s| s.trim().trim_matches('"').to_string()).filter(|s| !s.is_empty()).collect();
        }
    }
    panic!("deny.toml has no [licenses] allow list");
}

/// Evaluates an SPDX license expression (`OR`, `AND`, `WITH`, parentheses and the legacy `/`).
fn spdx_allowed(expression: &str, allowed: &BTreeSet<String>) -> Result<bool, String> {
    let spaced = expression.replace('(', " ( ").replace(')', " ) ").replace('/', " OR ");
    let tokens: Vec<&str> = spaced.split_whitespace().collect();
    struct Parser<'a> {
        tokens: Vec<&'a str>,
        at: usize,
        allowed: &'a BTreeSet<String>,
    }
    impl<'a> Parser<'a> {
        fn peek(&self) -> Option<&'a str> {
            self.tokens.get(self.at).copied()
        }
        fn next(&mut self) -> Result<&'a str, String> {
            let token = self.tokens.get(self.at).copied().ok_or("unexpected end of expression")?;
            self.at += 1;
            Ok(token)
        }
        fn or(&mut self) -> Result<bool, String> {
            let mut value = self.and()?;
            while self.peek() == Some("OR") {
                self.at += 1;
                value |= self.and()?;
            }
            Ok(value)
        }
        fn and(&mut self) -> Result<bool, String> {
            let mut value = self.atom()?;
            while self.peek() == Some("AND") {
                self.at += 1;
                value &= self.atom()?;
            }
            Ok(value)
        }
        fn atom(&mut self) -> Result<bool, String> {
            let token = self.next()?;
            let value = if token == "(" {
                let value = self.or()?;
                if self.next()? != ")" {
                    return Err("missing ')'".into());
                }
                value
            } else if ["AND", "OR", "WITH", ")"].contains(&token) {
                return Err(format!("unexpected {token}"));
            } else {
                self.allowed.contains(token.trim_end_matches('+'))
            };
            if self.peek() == Some("WITH") {
                // License exceptions only grant additional permissions.
                self.at += 1;
                self.next()?;
            }
            Ok(value)
        }
    }
    let mut parser = Parser { tokens, at: 0, allowed };
    let value = parser.or()?;
    if parser.at != parser.tokens.len() {
        return Err(format!("trailing tokens in {expression:?}"));
    }
    Ok(value)
}

#[test]
fn spdx_evaluator_follows_or_and_with_precedence() {
    let allowed: BTreeSet<String> = ["MIT", "Apache-2.0", "Unicode-3.0"].iter().map(|s| s.to_string()).collect();
    assert_eq!(spdx_allowed("MIT", &allowed), Ok(true));
    assert_eq!(spdx_allowed("GPL-3.0", &allowed), Ok(false));
    assert_eq!(spdx_allowed("MIT OR GPL-3.0", &allowed), Ok(true));
    assert_eq!(spdx_allowed("MIT AND GPL-3.0", &allowed), Ok(false));
    assert_eq!(spdx_allowed("(MIT OR Apache-2.0) AND Unicode-3.0", &allowed), Ok(true));
    assert_eq!(spdx_allowed("(MIT OR Apache-2.0) AND GPL-2.0", &allowed), Ok(false));
    assert_eq!(spdx_allowed("GPL-2.0 OR MIT AND Apache-2.0", &allowed), Ok(true), "AND binds tighter than OR");
    assert_eq!(spdx_allowed("Apache-2.0 WITH LLVM-exception", &allowed), Ok(true));
    assert_eq!(spdx_allowed("MIT/Apache-2.0", &allowed), Ok(true));
    assert!(spdx_allowed("(MIT", &allowed).is_err());
}

#[test]
fn deny_toml_allows_exactly_the_contract_licenses() {
    let expected: BTreeSet<String> = ALLOWED.iter().map(|s| s.to_string()).collect();
    assert_eq!(deny_allow_list(), expected);
}

#[test]
fn every_third_party_license_is_allowed() {
    let allowed = deny_allow_list();
    let packages = metadata_packages();
    assert!(packages.len() > 10);
    let mut rejected = Vec::new();
    for (name, version, license) in &packages {
        match license.as_deref().map(|l| spdx_allowed(l, &allowed)) {
            Some(Ok(true)) => {}
            other => rejected.push(format!("{name} {version}: {license:?} -> {other:?}")),
        }
    }
    assert!(rejected.is_empty(), "licenses outside the deny.toml allow list: {rejected:#?}");
}

#[test]
fn no_native_build_or_sys_crates() {
    let packages = metadata_packages();
    let forbidden: Vec<&String> =
        packages.iter().map(|(n, _, _)| n).filter(|n| n.ends_with("-sys") || FORBIDDEN.contains(&n.as_str())).collect();
    assert!(forbidden.is_empty(), "forbidden crates in the resolved graph: {forbidden:?}");
}

#[test]
fn contract_versions_are_pinned() {
    let packages: BTreeMap<String, String> = metadata_packages().into_iter().map(|(n, v, _)| (n, v)).collect();
    for (name, version) in [
        ("laz", "0.14.0"),
        ("image-webp", "0.2.4"),
        ("crc32fast", "1.5.6"),
        ("rayon", "1.12.0"),
        ("serde", "1.0.229"),
        ("serde_json", "1.0.154"),
        ("clap", "4.6.10"),
        ("thiserror", "2.0.21"),
    ] {
        assert_eq!(packages.get(name).map(String::as_str), Some(version), "{name}");
    }
}
