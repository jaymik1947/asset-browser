use base64::Engine;
use fast_image_resize as fir;
use serde::Serialize;
use std::cell::RefCell;
use std::fs::File;
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::path::Path;

const PSD_SIG: u32 = 0x3842_5053;
const IR_SIG: u32 = 0x3842_494d;
const MAX_IR_PAYLOAD: usize = 4 * 1024 * 1024;
const MAX_PASSTHROUGH_JPEG: usize = 128 * 1024;
const MAX_COMPOSITE_PIXELS: usize = 40_000_000;
const IO_BUF_CAP: usize = 256 * 1024;

const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "jfif", "png", "webp", "bmp", "gif", "ico", "tif", "tiff", "avif",
];

thread_local! {
    static RESIZER: RefCell<fir::Resizer> = RefCell::new(fir::Resizer::new());
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ThumbResult {
    pub ok: bool,
    pub data_url: Option<String>,
    pub w: Option<u32>,
    pub h: Option<u32>,
    pub color_mode: Option<u16>,
    pub depth: Option<u16>,
    pub err: Option<String>,
}

impl ThumbResult {
    pub fn fail(err: &str) -> Self {
        Self {
            ok: false,
            err: Some(err.to_string()),
            ..Default::default()
        }
    }
}

/// 渲染结果：JPEG 字节 + 元数据（不含 base64，避免预生成时无谓的编解码往返）
pub struct ThumbData {
    pub jpeg: Vec<u8>,
    pub w: Option<u32>,
    pub h: Option<u32>,
    pub color_mode: Option<u16>,
    pub depth: Option<u16>,
}

fn be_u32(b: &[u8]) -> Option<u32> {
    if b.len() < 4 {
        return None;
    }
    Some(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
}

fn be_u16(b: &[u8]) -> Option<u16> {
    if b.len() < 2 {
        return None;
    }
    Some(u16::from_be_bytes([b[0], b[1]]))
}

fn find_jpeg_end(buf: &[u8], start: usize) -> usize {
    if buf.len() < 4 {
        return buf.len();
    }
    let mut i = buf.len() - 2;
    while i > start {
        if buf[i] == 0xff && buf[i + 1] == 0xd9 {
            return i + 2;
        }
        i -= 1;
    }
    buf.len()
}

/// 扫描 JPEG SOF 标记读取 (width, height, components)，不解码像素
pub fn jpeg_sof_info(buf: &[u8]) -> Option<(u32, u32, u8)> {
    if buf.len() < 4 || buf[0] != 0xff || buf[1] != 0xd8 {
        return None;
    }
    let mut i = 2usize;
    while i + 3 < buf.len() {
        if buf[i] != 0xff {
            i += 1;
            continue;
        }
        while i < buf.len() && buf[i] == 0xff {
            i += 1;
        }
        if i >= buf.len() {
            break;
        }
        let marker = buf[i];
        i += 1;
        // 独立标记（无长度字段）
        if marker == 0xd8 || marker == 0xd9 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        if marker == 0xda {
            // 到达扫描数据区仍未找到 SOF
            break;
        }
        if i + 2 > buf.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([buf[i], buf[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > buf.len() {
            break;
        }
        if matches!(marker, 0xc0 | 0xc1 | 0xc2) {
            if seg_len >= 8 {
                let h = u16::from_be_bytes([buf[i + 3], buf[i + 4]]) as u32;
                let w = u16::from_be_bytes([buf[i + 5], buf[i + 6]]) as u32;
                let comps = buf[i + 7];
                return Some((w, h, comps));
            }
            return None;
        }
        i += seg_len;
    }
    None
}

fn unpack_bits_into(src: &[u8], dst: &mut [u8]) {
    let mut di = 0usize;
    let mut si = 0usize;
    let dlen = dst.len();
    while si < src.len() && di < dlen {
        let n = src[si] as i8;
        si += 1;
        if n >= 0 {
            let avail = src.len() - si;
            let cnt = (n as usize + 1).min(dlen - di).min(avail);
            dst[di..di + cnt].copy_from_slice(&src[si..si + cnt]);
            di += cnt;
            si += cnt;
        } else if n != -128 {
            let cnt = ((1i32 - n as i32) as usize).min(dlen - di);
            if si < src.len() {
                let v = src[si];
                dst[di..di + cnt].fill(v);
                di += cnt;
            }
            si += 1;
        }
    }
}

fn planes_to_rgb(planes: &[u8], plane: usize, loaded_ch: usize, color_mode: u16) -> Vec<u8> {
    let mut out = vec![0u8; plane * 3];
    if color_mode == 4 && loaded_ch >= 4 {
        for i in 0..plane {
            let c = planes[i] as u32;
            let m = planes[plane + i] as u32;
            let y = planes[plane * 2 + i] as u32;
            let k = planes[plane * 3 + i] as u32;
            out[i * 3] = ((c * k) / 255) as u8;
            out[i * 3 + 1] = ((m * k) / 255) as u8;
            out[i * 3 + 2] = ((y * k) / 255) as u8;
        }
    } else if loaded_ch >= 3 {
        for i in 0..plane {
            out[i * 3] = planes[i];
            out[i * 3 + 1] = planes[plane + i];
            out[i * 3 + 2] = planes[plane * 2 + i];
        }
    } else {
        for i in 0..plane {
            let v = planes[i];
            out[i * 3] = v;
            out[i * 3 + 1] = v;
            out[i * 3 + 2] = v;
        }
    }
    out
}

/// 在已打开的 PSD BufReader 上原地解码合成图，避免二次打开文件，且仅解 RGB/CMYK 所需通道
fn decode_composite_from_reader<R: Read + Seek>(
    r: &mut R,
    version: u16,
    channels: usize,
    width: usize,
    height: usize,
    depth: u16,
    color_mode: u16,
) -> Option<image::RgbImage> {
    if version != 1 || depth != 8 || channels == 0 || channels > 5 {
        return None;
    }
    if width == 0 || height == 0 || width.saturating_mul(height) > MAX_COMPOSITE_PIXELS {
        return None;
    }

    let mut b4 = [0u8; 4];
    r.read_exact(&mut b4).ok()?;
    let layer_len = u32::from_be_bytes(b4) as i64;
    r.seek(SeekFrom::Current(layer_len)).ok()?;

    let mut b2 = [0u8; 2];
    r.read_exact(&mut b2).ok()?;
    let comp = u16::from_be_bytes(b2);

    let plane = width * height;
    let need_ch = if color_mode == 4 {
        4.min(channels)
    } else {
        3.min(channels)
    };

    if comp == 0 {
        let mut data = vec![0u8; plane * need_ch];
        r.read_exact(&mut data).ok()?;
        let rgb = planes_to_rgb(&data, plane, need_ch, color_mode);
        return image::RgbImage::from_raw(width as u32, height as u32, rgb);
    }

    if comp != 1 {
        return None;
    }

    // 一次读完整张行长表（减少数千次 2 字节微小读调用）
    let total_rows = channels * height;
    let mut raw_counts = vec![0u8; total_rows * 2];
    r.read_exact(&mut raw_counts).ok()?;

    let mut planes = vec![0u8; plane * need_ch];
    let mut row: Vec<u8> = Vec::with_capacity(width * 2);

    for ch in 0..need_ch {
        let base = ch * plane;
        for y in 0..height {
            let idx = (ch * height + y) * 2;
            let n = u16::from_be_bytes([raw_counts[idx], raw_counts[idx + 1]]) as usize;
            row.resize(n, 0);
            if n > 0 {
                r.read_exact(&mut row).ok()?;
            }
            let start = base + y * width;
            unpack_bits_into(&row, &mut planes[start..start + width]);
        }
    }

    let rgb = planes_to_rgb(&planes, plane, need_ch, color_mode);
    image::RgbImage::from_raw(width as u32, height as u32, rgb)
}

/// 缩放为 RgbImage：优先使用 fast_image_resize SIMD（复用线程局部 scratch buffer）
pub fn scale_to_rgb8(img: image::DynamicImage, size: u32) -> image::RgbImage {
    let rgb = img.into_rgb8();
    let (w, h) = (rgb.width(), rgb.height());
    let longest = w.max(h);
    if longest <= size || longest == 0 {
        return rgb;
    }
    let ratio = size as f32 / longest as f32;
    let nw = ((w as f32) * ratio).round().max(1.0) as u32;
    let nh = ((h as f32) * ratio).round().max(1.0) as u32;

    if let Ok(src) = fir::images::ImageRef::new(w, h, rgb.as_raw(), fir::PixelType::U8x3) {
        let mut dst = fir::images::Image::new(nw, nh, fir::PixelType::U8x3);
        let opts = fir::ResizeOptions::new()
            .resize_alg(fir::ResizeAlg::Convolution(fir::FilterType::Bilinear));
        let ok = RESIZER.with(|cell| cell.borrow_mut().resize(&src, &mut dst, &opts).is_ok());
        if ok {
            if let Some(out) = image::RgbImage::from_raw(nw, nh, dst.into_vec()) {
                return out;
            }
        }
    }

    image::imageops::resize(&rgb, nw, nh, image::imageops::FilterType::Triangle)
}

fn encode_jpeg_rgb(rgb: &image::RgbImage) -> Option<Vec<u8>> {
    let mut out: Vec<u8> = Vec::with_capacity(24 * 1024);
    let mut cur = Cursor::new(&mut out);
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cur, 84);
    enc.encode(
        rgb.as_raw(),
        rgb.width(),
        rgb.height(),
        image::ExtendedColorType::Rgb8,
    )
    .ok()?;
    Some(out)
}

/// JPEG 用 IDCT 缩放解码：
/// 按目标边长请求 scale，jpeg-decoder 会挑最小的 1/2、1/4、1/8 且保证输出 ≥ target，
/// 比解全图再缩放快得多。
fn decode_jpeg_scaled(path: &Path, target: u32) -> Result<image::DynamicImage, String> {
    let f = File::open(path).map_err(|_| "open-failed".to_string())?;
    let r = BufReader::with_capacity(IO_BUF_CAP, f);
    let mut dec = jpeg_decoder::Decoder::new(r);
    dec.read_info().map_err(|_| "jpeg-info".to_string())?;

    let (ow, oh) = dec.info().map(|i| (i.width, i.height)).unwrap_or((0, 0));
    let long = ow.max(oh) as u32;
    if long > target && target > 0 {
        let req = target.max(1).min(u16::MAX as u32) as u16;
        let _ = dec.scale(req, req);
    }

    let pixels = dec.decode().map_err(|_| "jpeg-decode".to_string())?;
    let info = dec.info().ok_or("jpeg-info-missing")?;
    let (w, h) = (info.width as u32, info.height as u32);

    let rgb: Vec<u8> = match info.pixel_format {
        jpeg_decoder::PixelFormat::RGB24 => pixels,
        jpeg_decoder::PixelFormat::L8 => {
            let mut v = Vec::with_capacity(pixels.len() * 3);
            for p in pixels {
                v.push(p);
                v.push(p);
                v.push(p);
            }
            v
        }
        _ => return Err("jpeg-format".into()),
    };

    let buf = image::RgbImage::from_raw(w, h, rgb).ok_or("jpeg-buffer")?;
    Ok(image::DynamicImage::ImageRgb8(buf))
}

fn render_psd(path: &Path, size: u32) -> Result<ThumbData, String> {
    let f = File::open(path).map_err(|_| "open-failed".to_string())?;
    let mut r = BufReader::with_capacity(IO_BUF_CAP, f);

    let mut head = [0u8; 26];
    r.read_exact(&mut head).map_err(|_| "psd-parse-failed".to_string())?;
    if be_u32(&head[0..4]) != Some(PSD_SIG) {
        return Err("psd-parse-failed".into());
    }

    let version = be_u16(&head[4..6]).ok_or("psd-parse-failed")?;
    let channels = be_u16(&head[12..14]).ok_or("psd-parse-failed")? as usize;
    let height = be_u32(&head[14..18]).ok_or("psd-parse-failed")?;
    let width = be_u32(&head[18..22]).ok_or("psd-parse-failed")?;
    let depth = be_u16(&head[22..24]).ok_or("psd-parse-failed")?;
    let color_mode = be_u16(&head[24..26]).ok_or("psd-parse-failed")?;

    let mut b4 = [0u8; 4];
    r.read_exact(&mut b4).map_err(|_| "psd-parse-failed".to_string())?;
    let cm_len = u32::from_be_bytes(b4) as i64;
    r.seek(SeekFrom::Current(cm_len)).map_err(|_| "psd-parse-failed".to_string())?;

    r.read_exact(&mut b4).map_err(|_| "psd-parse-failed".to_string())?;
    let ir_len = u32::from_be_bytes(b4) as u64;
    let ir_start = r.stream_position().map_err(|_| "psd-parse-failed".to_string())?;
    let ir_end = ir_start.saturating_add(ir_len);

    // 流式扫描资源块：直接 seek 跳过数 MB 的 XMP/ICC/路径块，命中 1036 立刻退出
    let mut pos = ir_start;
    let mut found_1036: Option<Vec<u8>> = None;
    let mut fallback_1033: Option<Vec<u8>> = None;

    while pos.saturating_add(12) <= ir_end {
        let mut bh = [0u8; 7];
        if r.read_exact(&mut bh).is_err() {
            break;
        }
        if be_u32(&bh[0..4]) != Some(IR_SIG) {
            break;
        }
        let id = u16::from_be_bytes([bh[4], bh[5]]);
        let name_len = bh[6] as u64;
        let name_pad = if (1 + name_len) % 2 == 0 { 0u64 } else { 1u64 };
        let name_skip = name_len + name_pad;
        if pos.saturating_add(6 + 1 + name_skip + 4) > ir_end {
            break;
        }
        if name_skip > 0 && r.seek(SeekFrom::Current(name_skip as i64)).is_err() {
            break;
        }
        if r.read_exact(&mut b4).is_err() {
            break;
        }
        let res_size = u32::from_be_bytes(b4) as u64;
        let padded = res_size + (res_size % 2);
        let data_pos = pos + 6 + 1 + name_skip + 4;
        let next_pos = data_pos.saturating_add(padded);
        if data_pos >= ir_end {
            break;
        }

        if (id == 1036 || id == 1033) && res_size <= MAX_IR_PAYLOAD as u64 {
            let read_len = res_size.min(ir_end - data_pos) as usize;
            let mut payload = vec![0u8; read_len];
            if r.read_exact(&mut payload).is_err() {
                break;
            }
            if res_size % 2 == 1 {
                let _ = r.seek(SeekFrom::Current(1));
            }
            let mut s = 0usize;
            if !(payload.first() == Some(&0xff) && payload.get(1) == Some(&0xd8)) {
                s = 28;
            }
            if s + 2 < payload.len() && payload[s] == 0xff && payload[s + 1] == 0xd8 {
                let e = find_jpeg_end(&payload[s..], 2) + s;
                let jpeg = payload[s..e.min(payload.len())].to_vec();
                if id == 1036 {
                    found_1036 = Some(jpeg);
                    break;
                } else if fallback_1033.is_none() {
                    fallback_1033 = Some(jpeg);
                }
            }
        } else if r.seek(SeekFrom::Current(padded as i64)).is_err() {
            break;
        }

        pos = next_pos;
    }

    // 1036 缩略图直通：尺寸 ≤ target 且为标准 RGB/灰度 JPEG 时直接存原始字节，零解码重编码
    if let Some(jpeg) = found_1036 {
        if jpeg.len() <= MAX_PASSTHROUGH_JPEG {
            if let Some((tw, th, comps)) = jpeg_sof_info(&jpeg) {
                if (comps == 1 || comps == 3) && tw > 0 && th > 0 && tw.max(th) <= size {
                    return Ok(ThumbData {
                        jpeg,
                        w: Some(width),
                        h: Some(height),
                        color_mode: Some(color_mode),
                        depth: Some(depth),
                    });
                }
            }
        }
        let img = image::load_from_memory(&jpeg).map_err(|_| "thumb-decode-failed".to_string())?;
        let rgb = scale_to_rgb8(img, size);
        let out_jpeg = encode_jpeg_rgb(&rgb).ok_or("encode-failed")?;
        return Ok(ThumbData {
            jpeg: out_jpeg,
            w: Some(width),
            h: Some(height),
            color_mode: Some(color_mode),
            depth: Some(depth),
        });
    }

    if let Some(jpeg) = fallback_1033 {
        let img = image::load_from_memory(&jpeg).map_err(|_| "thumb-decode-failed".to_string())?;
        let rgb = scale_to_rgb8(img, size);
        let out_jpeg = encode_jpeg_rgb(&rgb).ok_or("encode-failed")?;
        return Ok(ThumbData {
            jpeg: out_jpeg,
            w: Some(width),
            h: Some(height),
            color_mode: Some(color_mode),
            depth: Some(depth),
        });
    }

    // 没有内嵌缩略图：直接在当前 BufReader 上 seek 到 Image Resources 末尾解码合成图
    r.seek(SeekFrom::Start(ir_end)).map_err(|_| "no-preview".to_string())?;
    let comp_rgb = decode_composite_from_reader(
        &mut r,
        version,
        channels,
        width as usize,
        height as usize,
        depth,
        color_mode,
    )
    .ok_or("no-preview")?;
    let scaled = scale_to_rgb8(image::DynamicImage::ImageRgb8(comp_rgb), size);
    let out_jpeg = encode_jpeg_rgb(&scaled).ok_or("encode-failed")?;

    Ok(ThumbData {
        jpeg: out_jpeg,
        w: Some(width),
        h: Some(height),
        color_mode: Some(color_mode),
        depth: Some(depth),
    })
}

fn render_image(path: &Path, size: u32) -> Result<ThumbData, String> {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if !IMAGE_EXTS.contains(&ext.as_str()) {
        return Err("unsupported".into());
    }

    let (img, orig_w, orig_h) = if ext == "jpg" || ext == "jpeg" || ext == "jfif" {
        match decode_jpeg_scaled(path, size) {
            Ok(i) => {
                let (w, h) = (i.width(), i.height());
                (i, Some(w), Some(h))
            }
            Err(_) => {
                let f = File::open(path).map_err(|_| "decode-failed".to_string())?;
                let r = BufReader::with_capacity(IO_BUF_CAP, f);
                let i = image::ImageReader::new(r)
                    .with_guessed_format()
                    .map_err(|_| "decode-failed".to_string())?
                    .decode()
                    .map_err(|_| "decode-failed".to_string())?;
                let (w, h) = (i.width(), i.height());
                (i, Some(w), Some(h))
            }
        }
    } else {
        let f = File::open(path).map_err(|_| "decode-failed".to_string())?;
        let r = BufReader::with_capacity(IO_BUF_CAP, f);
        let i = image::ImageReader::new(r)
            .with_guessed_format()
            .map_err(|_| "decode-failed".to_string())?
            .decode()
            .map_err(|_| "decode-failed".to_string())?;
        let (w, h) = (i.width(), i.height());
        (i, Some(w), Some(h))
    };

    let scaled = scale_to_rgb8(img, size);
    let jpeg = encode_jpeg_rgb(&scaled).ok_or("encode-failed")?;

    Ok(ThumbData {
        jpeg,
        w: orig_w,
        h: orig_h,
        color_mode: None,
        depth: None,
    })
}

/// 渲染缩略图，返回 JPEG 字节。预生成走这条路径，避免 base64 往返。
pub fn render_thumb(path: &str, size: u32) -> Result<ThumbData, String> {
    let p = Path::new(path);
    let ext = p
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if ext == "psd" || ext == "psb" {
        render_psd(p, size)
    } else {
        render_image(p, size)
    }
}

#[allow(dead_code)]
fn to_data_url(bytes: &[u8]) -> String {
    format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

#[allow(dead_code)]
pub fn get_thumb(path: &str, size: u32) -> ThumbResult {
    match render_thumb(path, size) {
        Ok(t) => ThumbResult {
            ok: true,
            data_url: Some(to_data_url(&t.jpeg)),
            w: t.w,
            h: t.h,
            color_mode: t.color_mode,
            depth: t.depth,
            err: None,
        },
        Err(e) => ThumbResult::fail(&e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sof_info_parses_valid_jpeg() {
        let img = image::RgbImage::new(320, 240);
        let jpeg = encode_jpeg_rgb(&img).unwrap();
        assert_eq!(jpeg_sof_info(&jpeg), Some((320, 240, 3)));
    }

    #[test]
    fn scale_to_rgb8_resizes_and_preserves_small() {
        let big = image::DynamicImage::ImageRgb8(image::RgbImage::new(1600, 1200));
        let out = scale_to_rgb8(big, 400);
        assert_eq!((out.width(), out.height()), (400, 300));

        let small = image::DynamicImage::ImageRgb8(image::RgbImage::new(200, 150));
        let out2 = scale_to_rgb8(small, 400);
        assert_eq!((out2.width(), out2.height()), (200, 150));
    }
}
