//! A small PNG writer: 8-bit RGB, one IDAT, fast deflate. Screenshots only
//! need to be valid and quick to produce; nothing here reads PNG.
#![cfg_attr(not(windows), allow(dead_code))]

use flate2::write::ZlibEncoder;
use flate2::Compression;
use std::io::Write;

fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let crc = crc32fast::hash(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

/// Encodes top-down BGRA pixels (alpha ignored) as an RGB PNG. Each row uses
/// the Sub filter, which suits screen content and costs almost nothing.
pub fn encode_bgra(pixels: &[u8], width: u32, height: u32) -> Vec<u8> {
    let (w, h) = (width as usize, height as usize);
    let mut raw = Vec::with_capacity(h * (1 + w * 3));
    for y in 0..h {
        raw.push(1u8);
        let row = &pixels[y * w * 4..(y + 1) * w * 4];
        let mut previous = [0u8; 3];
        for x in 0..w {
            let rgb = [row[x * 4 + 2], row[x * 4 + 1], row[x * 4]];
            raw.push(rgb[0].wrapping_sub(previous[0]));
            raw.push(rgb[1].wrapping_sub(previous[1]));
            raw.push(rgb[2].wrapping_sub(previous[2]));
            previous = rgb;
        }
    }
    let mut encoder = ZlibEncoder::new(Vec::with_capacity(raw.len() / 4), Compression::fast());
    // Writing to a Vec cannot fail.
    let _ = encoder.write_all(&raw);
    let compressed = encoder.finish().unwrap_or_default();
    let mut out = Vec::with_capacity(compressed.len() + 64);
    out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    let mut header = Vec::with_capacity(13);
    header.extend_from_slice(&width.to_be_bytes());
    header.extend_from_slice(&height.to_be_bytes());
    header.extend_from_slice(&[8, 2, 0, 0, 0]);
    chunk(&mut out, b"IHDR", &header);
    chunk(&mut out, b"IDAT", &compressed);
    chunk(&mut out, b"IEND", &[]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::ZlibDecoder;
    use std::io::Read;

    #[test]
    fn a_png_carries_its_size_and_its_pixels() {
        // 2x1: red, then blue (BGRA in).
        let png = encode_bgra(&[0, 0, 255, 255, 255, 0, 0, 255], 2, 1);
        assert_eq!(&png[1..4], b"PNG");
        assert_eq!(&png[12..16], b"IHDR");
        assert_eq!(u32::from_be_bytes(png[16..20].try_into().unwrap()), 2);
        assert_eq!(u32::from_be_bytes(png[20..24].try_into().unwrap()), 1);
        let idat_len = u32::from_be_bytes(png[33..37].try_into().unwrap()) as usize;
        assert_eq!(&png[37..41], b"IDAT");
        let mut raw = Vec::new();
        ZlibDecoder::new(&png[41..41 + idat_len])
            .read_to_end(&mut raw)
            .unwrap();
        // Sub filter: the second pixel is stored as its difference.
        assert_eq!(raw, vec![1, 255, 0, 0, 1, 0, 255]);
        assert!(png.ends_with(&[0xAE, 0x42, 0x60, 0x82]));
    }
}
