//! SIMD memchr-accelerated ANSI escape stripper.
//!
//! Strips CSI (`\x1b[...`), OSC (`\x1b]...(\x07|\x1b\\)`), DCS/SOS/PM/APC
//! (`\x1b[PX^_]...\x1b\\`), nF charset sequences (`\x1b(B`), and 2-byte ESC
//! sequences (`\x1b7`, `\x1b8`, `\x1bM`, etc.).

use std::borrow::Cow;

/// Returns `Cow::Borrowed` without allocating when `bytes` contains no `0x1b` byte.
pub fn strip_ansi_bytes(bytes: &[u8]) -> Cow<'_, [u8]> {
    let first_esc = match memchr::memchr(0x1b, bytes) {
        Some(pos) => pos,
        None => return Cow::Borrowed(bytes),
    };

    let len = bytes.len();
    let mut out = Vec::with_capacity(len);
    out.extend_from_slice(&bytes[..first_esc]);

    let mut i = first_esc;
    while i < len {
        let esc = match memchr::memchr(0x1b, &bytes[i..]) {
            Some(rel) => i + rel,
            None => {
                out.extend_from_slice(&bytes[i..]);
                break;
            }
        };
        if esc > i {
            out.extend_from_slice(&bytes[i..esc]);
        }
        if esc + 1 >= len {
            // Trailing lone ESC at end of input.
            out.push(0x1b);
            break;
        }

        let next = bytes[esc + 1];
        match next {
            b'[' => {
                // CSI: ESC [ [0x30..=0x3f]* [0x20..=0x2f]* [0x40..=0x7e]
                let mut j = esc + 2;
                while j < len && (0x30..=0x3f).contains(&bytes[j]) {
                    j += 1;
                }
                while j < len && (0x20..=0x2f).contains(&bytes[j]) {
                    j += 1;
                }
                if j < len && (0x40..=0x7e).contains(&bytes[j]) {
                    i = j + 1;
                } else {
                    out.push(0x1b);
                    i = esc + 1;
                }
            }
            b']' => {
                // OSC: ESC ] [^\x07\x1b]* (\x07 | \x1b\\)
                let body = esc + 2;
                match memchr::memchr2(0x07, 0x1b, &bytes[body..]) {
                    Some(rel) => {
                        let term = body + rel;
                        if bytes[term] == 0x07 {
                            i = term + 1;
                        } else if term + 1 < len && bytes[term + 1] == b'\\' {
                            i = term + 2;
                        } else {
                            // Unterminated OSC interrupted by another ESC.
                            out.extend_from_slice(&bytes[esc..term]);
                            i = term;
                        }
                    }
                    None => {
                        // Unterminated OSC at end of input; keep literal to match OSC_RE.
                        out.extend_from_slice(&bytes[esc..]);
                        break;
                    }
                }
            }
            b'P' | b'X' | b'^' | b'_' => {
                // DCS / SOS / PM / APC terminated by ST (\x1b\\) or BEL (\x07).
                let mut scan = esc + 2;
                let mut terminated = false;
                while scan < len {
                    match memchr::memchr2(0x07, 0x1b, &bytes[scan..]) {
                        Some(rel) => {
                            let pos = scan + rel;
                            if bytes[pos] == 0x07 {
                                i = pos + 1;
                                terminated = true;
                                break;
                            } else if pos + 1 < len && bytes[pos + 1] == b'\\' {
                                i = pos + 2;
                                terminated = true;
                                break;
                            } else {
                                scan = pos + 1;
                            }
                        }
                        None => break,
                    }
                }
                if !terminated {
                    out.extend_from_slice(&bytes[esc..]);
                    break;
                }
            }
            0x20..=0x2f => {
                // nF sequences (e.g. ESC ( B, ESC ) 0, ESC # 8): intermediates + final 0x30..=0x7e.
                let mut j = esc + 2;
                while j < len && (0x20..=0x2f).contains(&bytes[j]) {
                    j += 1;
                }
                if j < len && (0x30..=0x7e).contains(&bytes[j]) {
                    i = j + 1;
                } else {
                    out.push(0x1b);
                    i = esc + 1;
                }
            }
            0x30..=0x7e => {
                // Standard 2-byte ESC sequences (DECSC/DECRC, RI, IND, NEL, RIS, etc.).
                i = esc + 2;
            }
            _ => {
                out.push(0x1b);
                i = esc + 1;
            }
        }
    }

    Cow::Owned(out)
}
