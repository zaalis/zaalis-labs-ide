//! Windows' own OCR (Windows.Media.Ocr, in the user's languages) on the
//! image the model receives, so every frame is in that image's pixels.

use super::R;
use serde_json::{json, Value};
use std::sync::OnceLock;
use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::DataWriter;

/// Created once: building the engine costs more than reading a window.
fn engine() -> Option<&'static OcrEngine> {
    static ENGINE: OnceLock<Option<OcrEngine>> = OnceLock::new();
    ENGINE
        .get_or_init(|| OcrEngine::TryCreateFromUserProfileLanguages().ok())
        .as_ref()
}

fn round(v: f32) -> i64 {
    (v as f64).round_ties_even() as i64
}

pub fn read(pixels: &[u8], width: u32, height: u32, limit: usize) -> R<Vec<Value>> {
    let engine = engine().ok_or("ocr-unavailable: aucune langue OCR installée")?;
    let writer = DataWriter::new()?;
    writer.WriteBytes(pixels)?;
    let buffer = writer.DetachBuffer()?;
    let bitmap = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
        &buffer,
        BitmapPixelFormat::Bgra8,
        width as i32,
        height as i32,
        BitmapAlphaMode::Ignore,
    )?;
    let result = engine.RecognizeAsync(&bitmap)?.join()?;
    let mut lines = Vec::new();
    for line in result.Lines()? {
        if lines.len() >= limit {
            break;
        }
        let (mut left, mut top, mut right, mut bottom) = (f32::MAX, f32::MAX, 0f32, 0f32);
        for word in line.Words()? {
            let r = word.BoundingRect()?;
            left = left.min(r.X);
            top = top.min(r.Y);
            right = right.max(r.X + r.Width);
            bottom = bottom.max(r.Y + r.Height);
        }
        if right <= 0.0 {
            continue;
        }
        lines.push(json!({
            "text": line.Text()?.to_string(),
            "frame": [round(left), round(top), round(right - left), round(bottom - top)],
            "center": [round((left + right) / 2.0), round((top + bottom) / 2.0)],
        }));
    }
    Ok(lines)
}
