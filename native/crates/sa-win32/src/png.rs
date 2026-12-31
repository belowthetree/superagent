//! Zero-dependency pure-Rust PNG encoder and leak-free Win32 `HICON` → PNG converter.

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg() & 0xEDB8_8320;
            crc = (crc >> 1) ^ mask;
        }
    }
    !crc
}

fn adler32(data: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    for &byte in data {
        a = (a + byte as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

fn write_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let crc_start = out.len();
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let c = crc32(&out[crc_start..]);
    out.extend_from_slice(&c.to_be_bytes());
}

/// Encodes an RGBA8 image into a valid standard PNG using uncompressed DEFLATE stored blocks.
pub fn encode_rgba_to_png(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    let stride = (width as usize) * 4;
    debug_assert_eq!(rgba.len(), stride * (height as usize));

    let mut raw = Vec::with_capacity((stride + 1) * (height as usize));
    for y in 0..height as usize {
        raw.push(0); // filter type 0 (None)
        raw.extend_from_slice(&rgba[y * stride..(y + 1) * stride]);
    }

    let mut zlib = Vec::with_capacity(raw.len() + 64);
    zlib.extend_from_slice(&[0x78, 0x01]);
    let mut off = 0usize;
    while off < raw.len() {
        let len = (raw.len() - off).min(65535);
        let is_final = off + len >= raw.len();
        zlib.push(if is_final { 1 } else { 0 });
        let l = len as u16;
        zlib.extend_from_slice(&l.to_le_bytes());
        zlib.extend_from_slice(&(!l).to_le_bytes());
        zlib.extend_from_slice(&raw[off..off + len]);
        off += len;
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    write_chunk(&mut png, b"IHDR", &ihdr);
    write_chunk(&mut png, b"IDAT", &zlib);
    write_chunk(&mut png, b"IEND", &[]);
    png
}

#[cfg(windows)]
pub fn hicon_to_png(hicon: windows::Win32::UI::WindowsAndMessaging::HICON, size: i32) -> Option<Vec<u8>> {
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject,
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
    };
    use windows::Win32::UI::WindowsAndMessaging::{DrawIconEx, DI_MASK, DI_NORMAL};

    struct DcGuard(HDC);
    impl Drop for DcGuard {
        fn drop(&mut self) {
            if !self.0.0.is_null() {
                unsafe { let _ = DeleteDC(self.0); }
            }
        }
    }
    struct BmpGuard(HBITMAP);
    impl Drop for BmpGuard {
        fn drop(&mut self) {
            if !self.0.0.is_null() {
                unsafe { let _ = DeleteObject(HGDIOBJ(self.0.0)); }
            }
        }
    }

    if hicon.0.is_null() || size <= 0 {
        return None;
    }

    unsafe {
        let hdc = DcGuard(CreateCompatibleDC(None));
        if hdc.0.0.is_null() {
            return None;
        }
        let bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: size,
                biHeight: -size, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut c_void = std::ptr::null_mut();
        let Ok(dib_raw) = CreateDIBSection(Some(hdc.0), &bi, DIB_RGB_COLORS, &mut bits, None, 0) else {
            return None;
        };
        let dib = BmpGuard(dib_raw);
        if dib.0.0.is_null() || bits.is_null() {
            return None;
        }
        let pixel_bytes = (size as usize) * (size as usize) * 4;
        std::ptr::write_bytes(bits as *mut u8, 0, pixel_bytes);

        let old = SelectObject(hdc.0, HGDIOBJ(dib.0.0));
        let draw_ok = DrawIconEx(hdc.0, 0, 0, hicon, size, size, 0, None, DI_NORMAL).is_ok();
        let _ = SelectObject(hdc.0, old);
        if !draw_ok {
            return None;
        }

        let src = std::slice::from_raw_parts(bits as *const u8, pixel_bytes);
        let mut rgba = vec![0u8; pixel_bytes];
        let mut any_alpha = false;
        let mut any_rgb = false;
        for i in (0..pixel_bytes).step_by(4) {
            let b = src[i];
            let g = src[i + 1];
            let r = src[i + 2];
            let a = src[i + 3];
            rgba[i] = r;
            rgba[i + 1] = g;
            rgba[i + 2] = b;
            rgba[i + 3] = a;
            if a != 0 {
                any_alpha = true;
            }
            if r != 0 || g != 0 || b != 0 {
                any_rgb = true;
            }
        }

        if !any_alpha && any_rgb {
            std::ptr::write_bytes(bits as *mut u8, 0xFF, pixel_bytes);
            let old = SelectObject(hdc.0, HGDIOBJ(dib.0.0));
            let mask_ok = DrawIconEx(hdc.0, 0, 0, hicon, size, size, 0, None, DI_MASK).is_ok();
            let _ = SelectObject(hdc.0, old);
            if mask_ok {
                let mask_src = std::slice::from_raw_parts(bits as *const u8, pixel_bytes);
                let any_opaque = (0..pixel_bytes).step_by(4).any(|i| mask_src[i] < 128);
                if any_opaque {
                    for i in (0..pixel_bytes).step_by(4) {
                        // Mask bit 0 (black) = opaque, 255 (white) = transparent
                        rgba[i + 3] = if mask_src[i] < 128 { 255 } else { 0 };
                    }
                } else {
                    for i in (0..pixel_bytes).step_by(4) {
                        rgba[i + 3] = 255;
                    }
                }
            } else {
                for i in (0..pixel_bytes).step_by(4) {
                    rgba[i + 3] = 255;
                }
            }
        }

        Some(encode_rgba_to_png(size as u32, size as u32, &rgba))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_valid_png_signature_and_dimensions() {
        let rgba = vec![255u8, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255];
        let png = encode_rgba_to_png(2, 2, &rgba);
        assert_eq!(&png[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        assert_eq!(&png[12..16], b"IHDR");
        assert_eq!(u32::from_be_bytes(png[16..20].try_into().unwrap()), 2);
        assert_eq!(u32::from_be_bytes(png[20..24].try_into().unwrap()), 2);
        assert!(png.windows(4).any(|w| w == b"IEND"));
    }
}
