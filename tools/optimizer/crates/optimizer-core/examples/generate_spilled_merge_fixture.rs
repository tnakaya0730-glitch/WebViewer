//! Regenerate the cross-language spilled Merge fixture from the repository root:
//! cargo run --release --locked --manifest-path tools/optimizer/Cargo.toml --example generate_spilled_merge_fixture -- packages/core/test/fixtures/adr0005-spilled-merge

use std::{io::Write, path::PathBuf};

use optimizer_core::sog::{SogMode, SogOptions, Splats, convert, write_ply};
use optimizer_core::{OptimizeContext, Pipeline};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let output = PathBuf::from(std::env::args_os().nth(1).ok_or("expected the fixture output directory")?);
    let input = std::env::temp_dir().join(format!("webviewer-spilled-fixture-{}.ply", std::process::id()));
    let count = 32;
    let splats = Splats {
        position: vec![[0.25, -0.5, 0.75]; count],
        scale: vec![[-1.0, -2.0, -3.0]; count],
        rotation: vec![[1.0, 0.0, 0.0, 0.0]; count],
        dc: (0..count).map(|i| [i as f32 * 0.02 - 0.3, 0.2, -0.1]).collect(),
        opacity: vec![-2.0; count],
        coefficients: 3,
        rest: (0..count).flat_map(|i| (0..9).map(move |k| ((i + k * 3) % 11) as f32 * 0.015 - 0.07)).collect(),
    };
    std::fs::File::create_new(&input)?.write_all(&write_ply(&splats))?;
    let options = SogOptions {
        mode: SogMode::Streamed,
        min_node_splats: 2,
        force_out_of_core: true,
        // Identical positions put all 32 records in one bucket. A four-record
        // resident cap forces three levels of file-backed rank splitting.
        bucket_cap_override: Some(4),
        ..SogOptions::default()
    };
    let ctx = OptimizeContext { force: true, ..OptimizeContext::new(Pipeline::Sog) };
    let result = convert(&input, &output, &options, &ctx);
    std::fs::remove_file(&input)?;
    let report = result?;
    assert_eq!(report.details["execution"], "out-of-core");
    assert_eq!(report.details["coarsen"], "merge");
    assert_eq!((report.items, report.max_depth, report.nodes), (32, 3, 15));
    Ok(())
}
