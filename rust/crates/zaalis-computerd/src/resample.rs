//! Downscaling and the screen signature, on top-down BGRA pixels.
#![cfg_attr(not(windows), allow(dead_code))]

/// Area-average downscale (each output pixel is the mean of the source area
/// it covers): sharp text, no aliasing, and cheap. Never upscales.
pub fn downscale(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    if dw >= sw && dh >= sh {
        return src.to_vec();
    }
    // Horizontal pass into f32 rows, then vertical.
    let spans = |s: usize, d: usize| -> Vec<Vec<(usize, f32)>> {
        let ratio = s as f64 / d as f64;
        (0..d)
            .map(|i| {
                let start = i as f64 * ratio;
                let end = ((i + 1) as f64 * ratio).min(s as f64);
                let mut out = Vec::new();
                let mut p = start.floor() as usize;
                while (p as f64) < end && p < s {
                    let lo = (p as f64).max(start);
                    let hi = ((p + 1) as f64).min(end);
                    if hi > lo {
                        out.push((p, ((hi - lo) / ratio) as f32));
                    }
                    p += 1;
                }
                out
            })
            .collect()
    };
    let xs = spans(sw, dw);
    let ys = spans(sh, dh);
    let mut rows = vec![0f32; sh * dw * 3];
    for y in 0..sh {
        let line = &src[y * sw * 4..(y + 1) * sw * 4];
        for (x, span) in xs.iter().enumerate() {
            let (mut b, mut g, mut r) = (0f32, 0f32, 0f32);
            for &(p, weight) in span {
                b += line[p * 4] as f32 * weight;
                g += line[p * 4 + 1] as f32 * weight;
                r += line[p * 4 + 2] as f32 * weight;
            }
            let at = (y * dw + x) * 3;
            rows[at] = b;
            rows[at + 1] = g;
            rows[at + 2] = r;
        }
    }
    let mut out = vec![255u8; dw * dh * 4];
    for (y, span) in ys.iter().enumerate() {
        for x in 0..dw {
            let (mut b, mut g, mut r) = (0f32, 0f32, 0f32);
            for &(p, weight) in span {
                let at = (p * dw + x) * 3;
                b += rows[at] * weight;
                g += rows[at + 1] * weight;
                r += rows[at + 2] * weight;
            }
            let at = (y * dw + x) * 4;
            out[at] = b.round().clamp(0.0, 255.0) as u8;
            out[at + 1] = g.round().clamp(0.0, 255.0) as u8;
            out[at + 2] = r.round().clamp(0.0, 255.0) as u8;
        }
    }
    out
}

/// A 64x36 grey thumbnail as hex (the PowerShell bridge's `Signature`):
/// enough to tell whether the screen changed after an action.
pub fn signature(src: &[u8], width: usize, height: usize) -> String {
    let small = downscale(
        src,
        width,
        height,
        64.min(width.max(1)),
        36.min(height.max(1)),
    );
    let (w, h) = (64.min(width.max(1)), 36.min(height.max(1)));
    let mut hex = String::with_capacity(64 * 36 * 2);
    for y in 0..36 {
        for x in 0..64 {
            // A source smaller than the thumbnail is stretched.
            let (sx, sy) = (x * w / 64, y * h / 36);
            let at = (sy * w + sx) * 4;
            let grey =
                (small[at + 2] as u32 * 299 + small[at + 1] as u32 * 587 + small[at] as u32 * 114)
                    / 1000;
            hex.push_str(&format!("{grey:02x}"));
        }
    }
    hex
}

/// Pixels of two signatures that differ by more than 10 grey levels.
pub fn signature_distance(a: &str, b: &str) -> usize {
    if a.len() != b.len() {
        return usize::MAX;
    }
    a.as_bytes()
        .chunks(2)
        .zip(b.as_bytes().chunks(2))
        .filter(|(x, y)| {
            let value = |pair: &[u8]| {
                u8::from_str_radix(std::str::from_utf8(pair).unwrap_or("0"), 16).unwrap_or(0) as i32
            };
            (value(x) - value(y)).abs() > 10
        })
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downscaling_averages_the_covered_area() {
        // 4x1: black, white, black, white -> 2x1 mid grey.
        let src = [
            0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255,
        ];
        let out = downscale(&src, 4, 1, 2, 1);
        assert_eq!(&out[0..3], &[128, 128, 128]);
        assert_eq!(&out[4..7], &[128, 128, 128]);
        // Never upscales.
        assert_eq!(downscale(&src, 4, 1, 8, 2), src.to_vec());
    }

    #[test]
    fn a_signature_is_64_by_36_and_measures_change() {
        let white = vec![255u8; 128 * 72 * 4];
        let mut marked = white.clone();
        for y in 0..20 {
            for x in 0..40 {
                let at = (y * 128 + x) * 4;
                marked[at..at + 3].copy_from_slice(&[0, 0, 0]);
            }
        }
        let (a, b) = (signature(&white, 128, 72), signature(&marked, 128, 72));
        assert_eq!(a.len(), 64 * 36 * 2);
        assert_eq!(signature_distance(&a, &a), 0);
        assert_eq!(signature_distance(&a, &b), 200);
        assert_eq!(signature_distance(&a, "00"), usize::MAX);
    }
}
