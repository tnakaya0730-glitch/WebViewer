use super::{MAX_BUNDLE_SPLATS, OptimizerError, Result, SogOptions, ply::BASE_FIELDS};

pub(super) const MIB: u64 = 1024 * 1024;
pub(super) const BUCKET_WRITER_BYTES: usize = 128 * 1024;
const PASS2_WRITERS: u64 = 64 * BUCKET_WRITER_BYTES as u64;
const FIXED: u64 = 56 * MIB + PASS2_WRITERS;
pub(super) const CACHE_SAFE_SPLATS: usize = 786_432;
// Eight siblings fit in half the 625-subpage arena (~2.5M splats). The default
// 512 MiB viewer arena can need smaller leaves for staging.
pub(super) const MAX_LEAF_CAPACITY: usize = (625 / 2 / 8) * 4096;

pub(super) fn record_bytes(coefficients: usize) -> u64 {
    ((BASE_FIELDS + 3 * coefficients) * 4) as u64
}

fn per_chunk_scratch(coefficients: usize, count: usize, palette: usize) -> u64 {
    let entries = count.min(palette.clamp(1, super::MAX_PALETTE)) as u64;
    // Median-cut indices/heap, labels, centroids, centroid texture and codebook sampling.
    let palette_overhead = if coefficients == 0 { 0 } else { count as u64 * 6 + entries * (64 + coefficients as u64 * 32) };
    count as u64 * (record_bytes(coefficients) + 64) + palette_overhead
}

pub(super) struct SogMemoryPlan {
    pub summary_budget: u64,
    pub packer_budget: u64,
    pub max_file_splats: usize,
    pub sh_palette: usize,
    pub encode_slots: usize,
    pub bucket_ram_cap: u64,
    pub leaf_capacity: usize,
    in_memory_limit: u64,
}

impl SogMemoryPlan {
    pub fn new(options: &SogOptions, coefficients: usize, threads: usize) -> Result<Self> {
        let budget = options.memory_budget_bytes;
        let floor = match (options.browser_budget, coefficients == 15) {
            (true, true) => 768,
            (true, false) => 512,
            (false, true) => 1024,
            (false, false) => super::MIN_MEMORY_BUDGET_MB,
        };
        if budget < floor * MIB {
            return Err(OptimizerError::TooLarge(format!(
                "Streamed SOG requires a memory budget of at least {floor} MiB for this SH degree"
            )));
        }
        let min_node = options.min_node_splats.max(1);
        let mut max_file_splats = options.max_file_splats.clamp(1, CACHE_SAFE_SPLATS);
        let sh3_chunk_clamped =
            coefficients == 15 && (options.browser_budget || budget <= 1024 * MIB) && max_file_splats > 65_536;
        if sh3_chunk_clamped {
            max_file_splats = 65_536;
        }
        if min_node > max_file_splats {
            let budget_hint = if sh3_chunk_clamped && !options.browser_budget {
                " or raise --memory-budget-mb above 1024 for larger SH3 chunks"
            } else {
                ""
            };
            return Err(OptimizerError::TooLarge(format!(
                "--min-node-splats ({min_node}) exceeds the effective --max-file-splats ({max_file_splats}); reduce --min-node-splats or increase --max-file-splats{budget_hint}"
            )));
        }
        let leaf_capacity = min_node.saturating_mul(4).min(max_file_splats);
        if leaf_capacity > MAX_LEAF_CAPACITY {
            return Err(OptimizerError::TooLarge(format!(
                "--min-node-splats must be at most {} for the Streamed SOG refinement budget",
                MAX_LEAF_CAPACITY / 4
            )));
        }

        let rec_bytes = record_bytes(coefficients);
        let merge_bytes = rec_bytes + 24;
        let summary_budget = (128 * MIB).min(budget / 8);
        let packer_budget = (256 * MIB).min(budget / 4);
        let sh_palette = if options.browser_budget && max_file_splats <= 65_536 && options.sh_palette == super::MAX_PALETTE {
            (max_file_splats / 4).max(1)
        } else {
            options.sh_palette
        };
        let scratch = per_chunk_scratch(coefficients, max_file_splats, sh_palette);
        // The largest reduction gathers eight child summaries and produces a
        // parent, even when the children came from disk.
        let min_working_set = leaf_capacity as u64 * (9 * merge_bytes + 8 * 8);
        let available = budget - FIXED - summary_budget - packer_budget;
        let (encode_slots, encode_bytes) = if options.external_encoders > 0 {
            let encode_bytes = BUCKET_WRITER_BYTES as u64;
            if available < min_working_set + encode_bytes {
                return Err(OptimizerError::TooLarge(
                    "memory budget cannot fit the LOD working set and chunk writer; raise --memory-budget-mb or reduce --min-node-splats".into(),
                ));
            }
            (options.external_encoders, encode_bytes)
        } else {
            let encode_budget =
                (budget / 3).min(scratch.saturating_mul(threads as u64)).min(available.saturating_sub(min_working_set));
            if encode_budget < scratch {
                return Err(OptimizerError::TooLarge(
                    "memory budget cannot fit one SOG encode and the LOD working set; raise --memory-budget-mb or reduce --max-file-splats".into(),
                ));
            }
            let slots = (encode_budget / scratch).clamp(1, threads as u64) as usize;
            (slots, slots as u64 * scratch)
        };
        let bucket_ram_cap = (available - encode_bytes) / (rec_bytes * 5 / 2);
        let in_memory_limit = (budget - FIXED - packer_budget - encode_bytes) / (merge_bytes * 5 / 2);
        Ok(Self {
            summary_budget,
            packer_budget,
            max_file_splats,
            sh_palette,
            encode_slots,
            bucket_ram_cap,
            leaf_capacity,
            in_memory_limit,
        })
    }

    pub fn in_memory(&self, count: u64, options: &SogOptions) -> bool {
        !options.force_out_of_core && count <= u32::MAX.into() && count <= self.in_memory_limit
    }

    pub fn validate_bundle(count: u64, coefficients: usize, options: &SogOptions) -> Result<()> {
        if count > MAX_BUNDLE_SPLATS as u64 {
            return Err(OptimizerError::TooLarge(format!(
                "{count} splats exceed the {MAX_BUNDLE_SPLATS} limit of a single SOG; use --mode streamed"
            )));
        }
        let per_chunk = per_chunk_scratch(coefficients, count as usize, options.sh_palette);
        if FIXED + per_chunk > options.memory_budget_bytes {
            return Err(OptimizerError::TooLarge(
                "the SOG bundle exceeds the memory budget; use --mode streamed or raise --memory-budget-mb".into(),
            ));
        }
        Ok(())
    }
}
