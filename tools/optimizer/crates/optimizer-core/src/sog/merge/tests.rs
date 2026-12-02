use super::*;

fn source(coefficients: usize, n: usize) -> Summary {
    let mut data = Summary::with_capacity(coefficients, n);
    for i in 0..n {
        data.splats.position.push([0.0; 3]);
        data.splats.scale.push([0.0; 3]);
        data.splats.rotation.push([1.0, 0.0, 0.0, 0.0]);
        data.splats.dc.push([i as f32 / 10.0, -0.2, 0.3]);
        data.splats.opacity.push(-2.0);
        data.splats.rest.extend((0..coefficients * 3).map(|k| ((k * 73 + i * 21) % 127) as f32 * 0.017 - 0.3));
        data.mass.push(leaf_mass(data.splats.scale[i], data.splats.opacity[i]));
    }
    data
}

fn merge_indices(source: &Summary, indices: &[u32]) -> Summary {
    let mut result = Summary::with_capacity(source.splats.coefficients, 1);
    result.merge(source, indices, &mut Vec::new());
    result
}

fn close(a: f64, b: f64, tolerance: f64) {
    assert!((a - b).abs() <= tolerance, "{a} vs {b} (tolerance {tolerance})");
}

fn assert_covariance(actual: Matrix, expected: Matrix, tolerance: f64) {
    for (a, b) in actual.into_iter().flatten().zip(expected.into_iter().flatten()) {
        close(a, b, tolerance);
    }
}

#[test]
fn single_splat_preserves_every_bit_and_additive_mass() {
    let mut data = source(15, 1);
    data.splats.position[0] = [-0.0, 3.0, 5.0];
    data.splats.scale[0] = [-0.0, -31.0, 42.0];
    data.splats.rotation[0] = [3.0, -0.0, 5.0, -2.0];
    data.splats.dc[0][2] = -0.0;
    data.splats.opacity[0] = -0.0;
    data.splats.rest[44] = -0.0;
    data.mass[0] = [0.12345, 0.56789, 0.34567];
    let coarse = merge_indices(&data, &[0]);
    let mut before = [0.0; super::super::ply::MAX_FIELDS];
    let mut after = before;
    data.splats.record(0, &mut before);
    coarse.splats.record(0, &mut after);
    assert_eq!(before.map(f32::to_bits), after.map(f32::to_bits));
    assert_eq!(data.mass, coarse.mass);
}

#[test]
fn jacobi_shepperd_rotated_covariance_and_bounds_at_normal_and_tiny_scales() {
    for shift in [0.0, -18.0] {
        let mut data = source(0, 2);
        let scale = [shift - 1.4, shift + 0.6, shift - 0.15];
        let q = [0.25, 0.5, -0.3, 0.6];
        data.splats.scale.fill(scale);
        data.splats.rotation.fill(q);
        let expected = covariance(scale, q);
        assert!((expected[0][2] / expected[0][0]).abs() > 0.1);
        let coarse = merge_indices(&data, &[0, 1]);
        let actual = covariance(coarse.splats.scale[0], coarse.splats.rotation[0]);
        let tolerance = (2.0 * f64::from(shift)).exp() * 1e-5;
        assert_covariance(actual, expected, tolerance);
        let (lo, hi) = splat_bounds(&data.splats, 0, 0.0);
        for axis in 0..3 {
            close(hi[axis], 3.0 * expected[axis][axis].sqrt(), 1e-12);
            assert_eq!(lo[axis], -hi[axis]);
        }
    }
}

#[test]
fn additive_moments_and_sh_are_associative_without_outlier_caps() {
    let mut data = source(15, 4);
    for i in 0..4 {
        let t = i as f32;
        data.splats.position[i] = [0.7 * t, t.cos(), t.sin()];
        data.splats.rotation[i] = [0.8, t * 0.15, t * -0.11, 0.28];
        data.splats.scale[i] = [t * -0.07, -0.5, -0.9];
        data.splats.opacity[i] = -2.0 + t * 0.24;
        data.mass[i] = leaf_mass(data.splats.scale[i], data.splats.opacity[i]);
    }
    let direct = merge_indices(&data, &[0, 1, 2, 3]);
    let mut left = merge_indices(&data, &[0, 1]);
    let right = merge_indices(&data, &[2, 3]);
    left.splats.extend(right.splats);
    left.mass.extend(right.mass);
    let nested = merge_indices(&left, &[0, 1]);
    let a = direct.splats;
    let b = nested.splats;
    for (x, y) in
        a.position[0].into_iter().chain(a.dc[0]).chain(a.rest).zip(b.position[0].into_iter().chain(b.dc[0]).chain(b.rest))
    {
        close(f64::from(x), f64::from(y), 1e-6);
    }
    assert_covariance(covariance(a.scale[0], a.rotation[0]), covariance(b.scale[0], b.rotation[0]), 1e-6);
    close(sigmoid(a.opacity[0]), sigmoid(b.opacity[0]), 1e-6);
    for i in 0..3 {
        close(nested.mass[0][i], direct.mass[0][i], 2e-15);
    }
}

#[test]
fn intersecting_squares_preserve_the_optical_depth_cap_when_grouped() {
    let mut data = source(0, 8);
    for i in 0..8 {
        let x = if i & 1 == 0 { -0.125 } else { 0.125 };
        let v = if i & 2 == 0 { -0.125 } else { 0.125 };
        data.splats.position[i] = if i < 4 { [x, v, 0.0] } else { [x, 0.0, v] };
        data.splats.scale[i] = [0.0, 0.0, -7.0];
        if i >= 4 {
            data.splats.rotation[i] = [std::f32::consts::FRAC_1_SQRT_2, std::f32::consts::FRAC_1_SQRT_2, 0.0, 0.0];
        }
        data.mass[i] = leaf_mass(data.splats.scale[i], data.splats.opacity[i]);
    }
    let direct = merge_indices(&data, &[0, 1, 2, 3, 4, 5, 6, 7]);
    let mut xy = merge_indices(&data, &[0, 1, 2, 3]);
    let xz = merge_indices(&data, &[4, 5, 6, 7]);
    xy.splats.extend(xz.splats);
    xy.mass.extend(xz.mass);
    let grouped = merge_indices(&xy, &[0, 1]);
    let expected = 1.0 - (1.0 - sigmoid(data.splats.opacity[0])).powi(8);
    close(sigmoid(direct.splats.opacity[0]), expected, 1e-6);
    close(sigmoid(grouped.splats.opacity[0]), expected, 1e-6);
}

#[test]
fn planar_lattice_conserves_transmittance_over_six_levels() {
    const SIDE: usize = 64;
    let mut data = source(0, SIDE * SIDE);
    for i in 0..data.splats.len() {
        data.splats.position[i] = [(i % SIDE) as f32, (i / SIDE) as f32, 0.0];
        data.splats.scale[i] = [0.0, 0.0, -7.0];
        data.mass[i] = leaf_mass(data.splats.scale[i], data.splats.opacity[i]);
    }
    // Face-on footprint integration gives the geometric mean transmittance.
    let transmittance = |s: &Summary| {
        let integrated_depth = (0..s.splats.len()).map(|i| leaf_mass(s.splats.scale[i], s.splats.opacity[i])[1]).sum::<f64>();
        (-integrated_depth / (SIDE * SIDE) as f64).exp()
    };
    let full = transmittance(&data);
    let total_o = data.mass.iter().map(|mass| mass[1]).sum::<f64>();
    let cancel = CancelToken::new();
    for level in 1..=6 {
        let target = data.splats.len() / 4;
        data = coarsen(&data, target, &cancel).unwrap();
        assert_eq!(data.splats.len(), target);
        assert!((transmittance(&data) / full - 1.0).abs() < 0.10, "level {level}");
        close(data.mass.iter().map(|mass| mass[1]).sum(), total_o, 1e-9);
    }
}

#[test]
fn coincident_splats_follow_beer_lambert_and_low_opacity_quantizes_to_zero() {
    let mut data = source(0, 3);
    for (i, opacity) in [-1.8, -2.4, -1.7].into_iter().enumerate() {
        data.splats.opacity[i] = opacity;
        data.mass[i] = leaf_mass(data.splats.scale[i], opacity);
    }
    let expected = 1.0 - data.splats.opacity.iter().map(|&v| 1.0 - sigmoid(v)).product::<f64>();
    let merged = merge_indices(&data, &[0, 1, 2]);
    close(sigmoid(merged.splats.opacity[0]), expected, 1e-8);
    let mut faint = source(0, 3);
    for (i, position) in [[0.0; 3], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]].into_iter().enumerate() {
        faint.splats.position[i] = position;
        faint.splats.scale[i] = [-7.0; 3];
        faint.splats.opacity[i] = -9.21024; // sigmoid is 1e-4
        faint.mass[i] = leaf_mass(faint.splats.scale[i], faint.splats.opacity[i]);
    }
    let coarse = merge_indices(&faint, &[0, 1, 2]);
    assert_eq!(coarse.splats.opacity[0], -14.0);
    assert_eq!((sigmoid(coarse.splats.opacity[0]) * 255.0).round() as u8, 0);
}

#[test]
fn extent_guard_keeps_exact_target_without_blending_a_distant_outlier() {
    let mut data = source(0, 1_024);
    for i in 0..1_023 {
        data.splats.position[i] = [i as f32 / 1_024.0, 0.0, 0.0];
    }
    data.splats.position[1_023] = [1_000.0, 0.0, 0.0];
    let result = coarsen(&data, 256, &CancelToken::new()).unwrap();
    assert_eq!(result.splats.len(), 256);
    assert!(result.splats.position.iter().all(|p| p[0] <= 1.0));
}

#[test]
fn outlier_weight_cap_does_not_change_additive_totals() {
    let mut data = source(0, 3);
    data.splats.position[2][0] = 1.0;
    data.mass = vec![[1.0, 2.0, 0.2], [1.0, 2.0, 0.3], [10_000.0, 100.0, 0.5]];
    let merged = merge_indices(&data, &[0, 1, 2]);
    close(f64::from(merged.splats.position[0][0]), 16.0 / 18.0, 1e-7);
    assert_eq!(merged.mass, [[10_002.0, 104.0, 1.0]]);
}
