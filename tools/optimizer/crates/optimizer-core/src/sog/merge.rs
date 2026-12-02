//! Bottom-up moment matching in PLY's Hamilton (w, x, y, z) convention.

use super::{CancelToken, MAX_LOG_SCALE, Result, Splats, sigmoid};

#[cfg(test)]
mod tests;

pub(super) type Bounds = ([f64; 3], [f64; 3]);
type Matrix = [[f64; 3]; 3];

pub(super) const EMPTY_BOUNDS: Bounds = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);

pub(super) fn extend_bounds(bounds: &mut Bounds, (lo, hi): Bounds) {
    for axis in 0..3 {
        bounds.0[axis] = bounds.0[axis].min(lo[axis]);
        bounds.1[axis] = bounds.1[axis].max(hi[axis]);
    }
}

pub(super) fn extent((lo, hi): Bounds) -> f64 {
    (0..3).map(|axis| hi[axis] - lo[axis]).fold(0.0, f64::max)
}

pub(super) fn longest_axis((lo, hi): Bounds) -> usize {
    (0..3).max_by(|&a, &b| (hi[a] - lo[a]).total_cmp(&(hi[b] - lo[b])).then(b.cmp(&a))).unwrap_or(0)
}

pub(super) fn position_bounds(splats: &Splats, indices: &[u32]) -> Bounds {
    let mut bounds = EMPTY_BOUNDS;
    for &i in indices {
        let p = splats.position[i as usize].map(f64::from);
        extend_bounds(&mut bounds, (p, p));
    }
    bounds
}

fn rotation(q: [f32; 4]) -> Matrix {
    let norm = q.iter().map(|&x| f64::from(x).powi(2)).sum::<f64>().sqrt();
    let [w, x, y, z] = if norm == 0.0 { [1.0, 0.0, 0.0, 0.0] } else { q.map(|s| f64::from(s) / norm) };
    [
        [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - w * z), 2.0 * (x * z + w * y)],
        [2.0 * (x * y + w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - w * x)],
        [2.0 * (x * z - w * y), 2.0 * (y * z + w * x), 1.0 - 2.0 * (x * x + y * y)],
    ]
}

fn variances(scale: [f32; 3], boost: f32) -> [f64; 3] {
    scale.map(|s| (2.0 * f64::from((s + boost).clamp(-MAX_LOG_SCALE, MAX_LOG_SCALE))).exp())
}

fn covariance(scale: [f32; 3], q: [f32; 4]) -> Matrix {
    let r = rotation(q);
    let d = variances(scale, 0.0);
    std::array::from_fn(|i| std::array::from_fn(|j| (0..3).map(|k| r[i][k] * d[k] * r[j][k]).sum()))
}

pub(super) fn splat_bounds(splats: &Splats, i: usize, boost: f32) -> Bounds {
    let d = variances(splats.scale[i], boost);
    let r = rotation(splats.rotation[i]);
    let half: [f64; 3] = r.map(|row| 3.0 * (0..3).map(|k| row[k] * row[k] * d[k]).sum::<f64>().sqrt());
    let p = splats.position[i].map(f64::from);
    (std::array::from_fn(|k| p[k] - half[k]), std::array::from_fn(|k| p[k] + half[k]))
}

fn eigensystem(mut a: Matrix) -> ([f64; 3], Matrix) {
    let threshold = 1e-12 * (a[0][0] + a[1][1] + a[2][2]).max(1e-30);
    let mut v = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for _ in 0..32 {
        if a[0][1].abs().max(a[0][2].abs()).max(a[1][2].abs()) <= threshold {
            break;
        }
        for (p, q) in [(0, 1), (0, 2), (1, 2)] {
            let off = a[p][q];
            if off.abs() <= threshold {
                continue;
            }
            let theta = (a[q][q] - a[p][p]) / (2.0 * off);
            let t = theta.signum() / (theta.abs() + theta.hypot(1.0));
            let c = 1.0 / t.hypot(1.0);
            let s = t * c;
            let k = 3 - p - q;
            let (kp, kq) = (a[k][p], a[k][q]);
            a[k][p] = c * kp - s * kq;
            a[p][k] = a[k][p];
            a[k][q] = s * kp + c * kq;
            a[q][k] = a[k][q];
            a[p][p] -= t * off;
            a[q][q] += t * off;
            a[p][q] = 0.0;
            a[q][p] = 0.0;
            for row in &mut v {
                (row[p], row[q]) = (c * row[p] - s * row[q], s * row[p] + c * row[q]);
            }
        }
    }
    let mut order = [0, 1, 2];
    order.sort_by(|&i, &j| a[j][j].total_cmp(&a[i][i]));
    let mut v = v.map(|row| order.map(|k| row[k]));
    let [x, y, z] = v;
    let det = x[0] * (y[1] * z[2] - y[2] * z[1]) + x[1] * (y[2] * z[0] - y[0] * z[2]) + x[2] * (y[0] * z[1] - y[1] * z[0]);
    if det < 0.0 {
        for row in &mut v {
            row[2] = -row[2];
        }
    }
    (order.map(|k| a[k][k]), v)
}

// Shepperd's method computes the largest quaternion component first, avoiding a
// division by a small trace for rotations near 180 degrees.
fn quaternion(r: Matrix) -> [f32; 4] {
    let d = [r[0][0], r[1][1], r[2][2]];
    let squares = [1.0 + d[0] + d[1] + d[2], 1.0 + d[0] - d[1] - d[2], 1.0 - d[0] + d[1] - d[2], 1.0 - d[0] - d[1] + d[2]];
    let k = (0..4).max_by(|&i, &j| squares[i].total_cmp(&squares[j])).unwrap_or(0);
    let (x, y, z) = (r[2][1] - r[1][2], r[0][2] - r[2][0], r[1][0] - r[0][1]);
    let (xy, xz, yz) = (r[1][0] + r[0][1], r[2][0] + r[0][2], r[2][1] + r[1][2]);
    let q = match k {
        0 => [squares[0], x, y, z],
        1 => [x, squares[1], xy, xz],
        2 => [y, xy, squares[2], yz],
        _ => [z, xz, yz, squares[3]],
    };
    let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
    q.map(|v| (v / norm) as f32)
}

fn alpha(opacity: f32) -> f64 {
    sigmoid(opacity).clamp(0.0, 1.0 - 1e-6)
}

pub(super) fn leaf_mass(scale: [f32; 3], opacity: f32) -> [f64; 3] {
    let mut scale = scale.map(|s| f64::from(s.clamp(-MAX_LOG_SCALE, MAX_LOG_SCALE)));
    scale.sort_unstable_by(|a, b| b.total_cmp(a));
    let area = (scale[0] + scale[1]).exp();
    let alpha = alpha(opacity);
    let tau = -(-alpha).ln_1p();
    [alpha * area, tau * area, tau]
}

pub(super) struct Summary {
    pub splats: Splats,
    /// Additive weight, area-weighted optical depth, and optical depth.
    pub mass: Vec<[f64; 3]>,
}

impl Summary {
    pub fn with_capacity(coefficients: usize, count: usize) -> Self {
        Self { splats: Splats::with_capacity(coefficients, count), mass: Vec::with_capacity(count) }
    }

    fn passthrough(&mut self, source: &Self, i: usize) {
        self.splats.push_from(&source.splats, i, 0.0);
        self.mass.push(source.mass[i]);
    }

    fn merge(&mut self, source: &Self, indices: &[u32], weights: &mut Vec<f64>) {
        if let &[single] = indices {
            self.passthrough(source, single as usize);
            return;
        }
        weights.clear();
        weights.extend(indices.iter().map(|&i| source.mass[i as usize][0]).filter(|&w| w > 0.0));
        let uniform = weights.is_empty();
        let cap = if uniform {
            1.0
        } else {
            let even = weights.len().is_multiple_of(2);
            let middle = weights.len() / 2;
            let (lower, upper, _) = weights.select_nth_unstable_by(middle, f64::total_cmp);
            let median = if even { (*upper + lower.iter().copied().fold(0.0, f64::max)) * 0.5 } else { *upper };
            16.0 * median
        };
        let effective = |i: usize| if uniform { 1.0 } else { source.mass[i][0].min(cap) };
        let mut mass = [0.0; 3];
        let mut total = 0.0;
        let mut mean = [0.0; 3];
        let mut dc = [0.0; 3];
        let mut sh = [0.0; 45];
        for &index in indices {
            let i = index as usize;
            let weight = effective(i);
            total += weight;
            for (sum, value) in mass.iter_mut().zip(source.mass[i]) {
                *sum += value;
            }
            for axis in 0..3 {
                mean[axis] += weight * f64::from(source.splats.position[i][axis]);
                dc[axis] += weight * f64::from(source.splats.dc[i][axis]);
            }
            for (sum, &coefficient) in sh.iter_mut().zip(source.splats.rest_of(i)) {
                *sum += weight * f64::from(coefficient);
            }
        }
        mean = mean.map(|v| v / total);
        let mut cov = [[0.0; 3]; 3];
        for &index in indices {
            let i = index as usize;
            let weight = effective(i) / total;
            let intrinsic = covariance(source.splats.scale[i], source.splats.rotation[i]);
            let delta: [f64; 3] = std::array::from_fn(|k| f64::from(source.splats.position[i][k]) - mean[k]);
            for (j, row) in cov.iter_mut().enumerate() {
                for (k, value) in row.iter_mut().enumerate() {
                    *value += weight * (intrinsic[j][k] + delta[j] * delta[k]);
                }
            }
        }
        let (lambda, vectors) = eigensystem(cov);
        let area = lambda[0].max(1e-36).sqrt() * lambda[1].max(1e-36).sqrt();
        let optical_depth = mass[1] / area.max(1e-18);
        let alpha_max = (-(-mass[2]).exp_m1()).min(1.0 - 1e-6);
        let alpha = (-(-optical_depth).exp_m1()).min(alpha_max);
        let opacity = if alpha <= 1e-6 { -14.0 } else { (alpha / (1.0 - alpha)).ln() as f32 };
        self.splats.position.push(mean.map(|v| v as f32));
        self.splats.rotation.push(quaternion(vectors));
        self.splats
            .scale
            .push(lambda.map(|v| (0.5 * v.max((-40.0_f64).exp()).ln()) as f32).map(|s| s.clamp(-MAX_LOG_SCALE, MAX_LOG_SCALE)));
        self.splats.dc.push(dc.map(|c| (c / total) as f32));
        self.splats.rest.extend(sh[..source.splats.coefficients * 3].iter().map(|c| (c / total) as f32));
        self.splats.opacity.push(opacity);
        self.mass.push(mass);
    }
}

pub(super) fn rank_cmp(splats: &Splats, axis: usize, a: u32, b: u32) -> std::cmp::Ordering {
    let x = splats.position[a as usize][axis];
    let y = splats.position[b as usize][axis];
    if x == y { a.cmp(&b) } else { x.total_cmp(&y) }
}

struct Clusters<'a> {
    source: &'a Summary,
    out: Summary,
    max_span: f64,
    weights: Vec<f64>,
    cancel: &'a CancelToken,
}

impl Clusters<'_> {
    fn partition(&mut self, indices: &mut [u32], target: usize) -> Result<()> {
        if self.out.splats.len().is_multiple_of(1024) {
            self.cancel.check()?;
        }
        let splats = &self.source.splats;
        let bounds = position_bounds(splats, indices);
        if target > 1 && indices.len() > 1 {
            let left = target / 2;
            let split = ((indices.len() as u64 * left as u64 / target as u64) as usize).clamp(1, indices.len() - 1);
            let axis = longest_axis(bounds);
            indices.select_nth_unstable_by(split, |&a, &b| rank_cmp(splats, axis, a, b));
            let (lower, upper) = indices.split_at_mut(split);
            self.partition(lower, left)?;
            return self.partition(upper, target - left);
        }
        let core = if extent(bounds) > self.max_span {
            // Retain the median core at this LOD. The full-detail child nodes
            // still contain the isolated splats. The half-span envelope also
            // bounds the distance between two retained core members.
            let middle = indices.len() / 2;
            let median: [f64; 3] = std::array::from_fn(|axis| {
                let (_, &mut index, _) = indices.select_nth_unstable_by(middle, |&a, &b| rank_cmp(splats, axis, a, b));
                f64::from(splats.position[index as usize][axis])
            });
            let mut kept = 0;
            for i in 0..indices.len() {
                let p = splats.position[indices[i] as usize];
                if (0..3).all(|axis| (f64::from(p[axis]) - median[axis]).abs() <= self.max_span * 0.5) {
                    indices.swap(kept, i);
                    kept += 1;
                }
            }
            if kept == 0 {
                let (i, _) = indices
                    .iter()
                    .enumerate()
                    .max_by(|(_, a), (_, b)| {
                        self.source.mass[**a as usize][0].total_cmp(&self.source.mass[**b as usize][0]).then(b.cmp(a))
                    })
                    .expect("cluster is nonempty");
                indices.swap(0, i);
            }
            &indices[..kept.max(1)]
        } else {
            indices
        };
        self.out.merge(self.source, core, &mut self.weights);
        Ok(())
    }
}

pub(super) fn coarsen(source: &Summary, target: usize, cancel: &CancelToken) -> Result<Summary> {
    let mut indices: Vec<_> = (0..source.splats.len() as u32).collect();
    let max_span = (4.0 * extent(position_bounds(&source.splats, &indices)) / (target as f64).cbrt().max(1.0)).max(1e-4);
    let mut clusters = Clusters {
        source,
        out: Summary::with_capacity(source.splats.coefficients, target),
        max_span,
        weights: Vec::new(),
        cancel,
    };
    clusters.partition(&mut indices, target)?;
    Ok(clusters.out)
}
