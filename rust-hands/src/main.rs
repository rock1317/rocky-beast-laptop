// Rocky Rust hands sidecar — original Rocky code.
// Architecture idea (small native engine beside Electron UI/brain) inspired
// by DeskDive (https://github.com/lymvista/DeskDive, MIT OR Apache-2.0).
// No DeskDive source code is copied in this file; see ../NOTICE-RUST-HANDS.md.
// Protocol: one JSON request per stdin line. One JSON response line, except
// "capture" which is a JSON header line followed by raw BGRA bytes.
use std::io::{BufRead, Write};
use std::time::Instant;

// ---------- tiny JSON helpers (requests come only from Rocky itself) ----------
fn get_str<'a>(s: &'a str, key: &str) -> Option<String> {
    let pat = format!("\"{}\":\"", key);
    let i = s.find(&pat)? + pat.len();
    let mut out = String::new();
    let mut chars = s[i..].chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => return Some(out),
            '\\' => match chars.next()? {
                'n' => out.push('\n'),
                't' => out.push('\t'),
                'r' => out.push('\r'),
                other => out.push(other),
            },
            c => out.push(c),
        }
    }
    None
}
fn get_num(s: &str, key: &str) -> Option<f64> {
    let pat = format!("\"{}\":", key);
    let i = s.find(&pat)? + pat.len();
    let rest = s[i..].trim_start();
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '-' || c == '.'))
        .unwrap_or(rest.len());
    rest[..end].parse().ok()
}
fn get_arr(s: &str, key: &str) -> Vec<f64> {
    let pat = format!("\"{}\":[", key);
    let Some(i) = s.find(&pat) else { return vec![] };
    let rest = &s[i + pat.len()..];
    let Some(end) = rest.find(']') else { return vec![] };
    rest[..end]
        .split(',')
        .filter_map(|v| v.trim().parse().ok())
        .collect()
}
fn esc(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o
}
fn b64decode(s: &str) -> Vec<u8> {
    fn val(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let mut out = Vec::new();
    let mut acc: u32 = 0;
    let mut bits = 0;
    for &c in s.as_bytes() {
        if c == b'=' { break; }
        if let Some(v) = val(c) {
            acc = (acc << 6) | v;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push((acc >> bits) as u8);
            }
        }
    }
    out
}
fn expand_drag(points: &[(i32, i32)], max_step: f64) -> Vec<(i32, i32)> {
    let mut out: Vec<(i32, i32)> = Vec::new();
    for &pt in points {
        if let Some(&prev) = out.last() {
            let d = ((pt.0 - prev.0) as f64).hypot((pt.1 - prev.1) as f64);
            let n = (d / max_step).ceil() as i32;
            for i in 1..n {
                out.push((
                    (prev.0 as f64 + (pt.0 - prev.0) as f64 * i as f64 / n as f64).round() as i32,
                    (prev.1 as f64 + (pt.1 - prev.1) as f64 * i as f64 / n as f64).round() as i32,
                ));
            }
        }
        if out.last() != Some(&pt) { out.push(pt); }
    }
    out
}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    use std::time::{Duration, Instant};
    pub type Hwnd = *mut c_void;
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub struct Rect { pub l: i32, pub t: i32, pub r: i32, pub b: i32 }
    #[repr(C)]
    struct LastInput { cb: u32, time: u32 }
    #[link(name = "user32")]
    extern "system" {
        fn SendInput(n: u32, input: *const u8, size: i32) -> u32;
        fn SetCursorPos(x: i32, y: i32) -> i32;
        fn GetCursorPos(p: *mut i32) -> i32;
        fn GetForegroundWindow() -> Hwnd;
        fn EnumWindows(cb: extern "system" fn(Hwnd, isize) -> i32, lp: isize) -> i32;
        fn IsWindowVisible(h: Hwnd) -> i32;
        fn IsIconic(h: Hwnd) -> i32;
        fn IsZoomed(h: Hwnd) -> i32;
        fn GetWindowRect(h: Hwnd, r: *mut Rect) -> i32;
        fn GetWindowTextLengthW(h: Hwnd) -> i32;
        fn GetWindowTextW(h: Hwnd, buf: *mut u16, n: i32) -> i32;
        fn GetClassNameW(h: Hwnd, buf: *mut u16, n: i32) -> i32;
        fn GetWindowThreadProcessId(h: Hwnd, pid: *mut u32) -> u32;
        fn GetLastInputInfo(info: *mut LastInput) -> i32;
        fn GetSystemMetrics(i: i32) -> i32;
        fn PostMessageW(h: Hwnd, msg: u32, w: usize, l: isize) -> i32;
        fn ShowWindow(h: Hwnd, cmd: i32) -> i32;
        fn SetForegroundWindow(h: Hwnd) -> i32;
        fn LockWorkStation() -> i32;
        fn SetProcessDPIAware() -> i32;
        fn GetDC(h: Hwnd) -> Hwnd;
        fn ReleaseDC(h: Hwnd, dc: Hwnd) -> i32;
    }
    #[link(name = "gdi32")]
    extern "system" {
        fn CreateCompatibleDC(dc: Hwnd) -> Hwnd;
        fn CreateCompatibleBitmap(dc: Hwnd, w: i32, h: i32) -> Hwnd;
        fn SelectObject(dc: Hwnd, obj: Hwnd) -> Hwnd;
        fn BitBlt(dst: Hwnd, x: i32, y: i32, w: i32, h: i32, src: Hwnd, sx: i32, sy: i32, rop: u32) -> i32;
        fn GetDIBits(dc: Hwnd, bmp: Hwnd, start: u32, lines: u32, bits: *mut u8, info: *mut u8, usage: u32) -> i32;
        fn DeleteObject(o: Hwnd) -> i32;
        fn DeleteDC(dc: Hwnd) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount() -> u32;
        fn GetCurrentProcessId() -> u32;
        fn GetCurrentProcess() -> Hwnd;
    }
    #[link(name = "powrprof")]
    extern "system" { fn SetSuspendState(hibernate: i32, force: i32, wake: i32) -> i32; }
    #[link(name = "psapi")]
    extern "system" { fn GetProcessMemoryInfo(p: Hwnd, counters: *mut u8, cb: u32) -> i32; }

    pub fn init() { unsafe { SetProcessDPIAware(); } } // physical pixels, match Electron/UIA
    pub fn pid() -> u32 { unsafe { GetCurrentProcessId() } }
    pub fn screen() -> (i32, i32) { unsafe { (GetSystemMetrics(0), GetSystemMetrics(1)) } }
    pub fn cursor() -> (i32, i32) {
        let mut p = [0i32; 2];
        unsafe { GetCursorPos(p.as_mut_ptr()) };
        (p[0], p[1])
    }
    pub fn last_input_age_ms() -> Option<u32> {
        let mut li = LastInput { cb: 8, time: 0 };
        unsafe {
            if GetLastInputInfo(&mut li) == 0 { return None; }
            Some(GetTickCount().wrapping_sub(li.time))
        }
    }
    pub fn working_set_mb() -> f64 {
        // PROCESS_MEMORY_COUNTERS: cb u32, pageFaults u32, then usize fields;
        // WorkingSetSize is the 3rd usize (offset 24 on x64).
        let mut buf = [0u8; 72];
        buf[0..4].copy_from_slice(&72u32.to_le_bytes());
        unsafe {
            if GetProcessMemoryInfo(GetCurrentProcess(), buf.as_mut_ptr(), 72) == 0 { return 0.0; }
        }
        let ws = u64::from_le_bytes(buf[24..32].try_into().unwrap());
        ws as f64 / 1048576.0
    }
    fn send(buf: &[u8; 40]) -> Result<(), String> {
        if unsafe { SendInput(1, buf.as_ptr(), 40) } == 0 {
            return Err("Windows blocked input to this window".into());
        }
        Ok(())
    }
    fn mouse(flags: u32, x: i32, y: i32, data: u32) -> Result<(), String> {
        let mut b = [0u8; 40];
        b[8..12].copy_from_slice(&x.to_le_bytes());
        b[12..16].copy_from_slice(&y.to_le_bytes());
        b[16..20].copy_from_slice(&data.to_le_bytes());
        b[20..24].copy_from_slice(&flags.to_le_bytes());
        send(&b)
    }
    fn key_event(code: u16, down: bool, unicode: bool, ext: bool) -> Result<(), String> {
        let mut b = [0u8; 40];
        b[0..4].copy_from_slice(&1u32.to_le_bytes());
        b[8..10].copy_from_slice(&(if unicode { 0 } else { code }).to_le_bytes());
        b[10..12].copy_from_slice(&(if unicode { code } else { 0 }).to_le_bytes());
        let flags: u32 = (if unicode { 4 } else if ext { 1 } else { 0 }) | if down { 0 } else { 2 };
        b[12..16].copy_from_slice(&flags.to_le_bytes());
        send(&b)
    }
    fn abs(v: i32, max: i32) -> i32 { (v as f64 * 65535.0 / (max - 1).max(1) as f64).round() as i32 }
    const MOVE: u32 = 1; const LDOWN: u32 = 2; const LUP: u32 = 4;
    const RDOWN: u32 = 8; const RUP: u32 = 0x10; const ABSOLUTE: u32 = 0x8000;

    pub fn move_to(x: i32, y: i32) -> Result<(), String> {
        if unsafe { SetCursorPos(x, y) } == 0 { return Err("Could not move pointer".into()); }
        Ok(())
    }
    pub fn click(x: i32, y: i32, right: bool, count: i32) -> Result<bool, String> {
        let saved = cursor();
        let (sw, sh) = screen();
        let (ax, ay) = (abs(x, sw), abs(y, sh));
        let down = (if right { RDOWN } else { LDOWN }) | MOVE | ABSOLUTE;
        let up = (if right { RUP } else { LUP }) | MOVE | ABSOLUTE;
        let r = (|| {
            mouse(MOVE | ABSOLUTE, ax, ay, 0)?;
            std::thread::sleep(Duration::from_millis(15));
            for _ in 0..count.max(1) {
                mouse(down, ax, ay, 0)?;
                std::thread::sleep(Duration::from_millis(15));
                mouse(up, ax, ay, 0)?;
            }
            Ok::<(), String>(())
        })();
        // Restore Harshith's cursor unless he moved it himself meanwhile.
        let cur = cursor();
        let mut restored = false;
        if cur != saved && ((cur.0 - x) as f64).hypot((cur.1 - y) as f64) <= 4.0 {
            restored = unsafe { SetCursorPos(saved.0, saved.1) } != 0;
        }
        r?;
        Ok(restored)
    }
    pub fn drag(points: &[(i32, i32)]) -> Result<(), String> {
        let pts = super::expand_drag(points, 8.0);
        if pts.len() < 2 { return Err("drag needs 2+ points".into()); }
        let (sw, sh) = screen();
        let ev = |flags: u32, p: (i32, i32)| mouse(flags, abs(p.0, sw), abs(p.1, sh), 0);
        ev(MOVE | ABSOLUTE, pts[0])?; // button up: land on start, no diagonal
        std::thread::sleep(Duration::from_millis(12));
        ev(LDOWN | MOVE | ABSOLUTE, pts[0])?;
        let mut result = Ok(());
        for &p in &pts[1..] {
            if let Err(e) = ev(MOVE | ABSOLUTE, p) { result = Err(e); break; }
            std::thread::sleep(Duration::from_millis(3));
        }
        let last = *pts.last().unwrap();
        let up = ev(LUP | MOVE | ABSOLUTE, last);
        result.and(up)
    }
    pub fn scroll(dy: i32) -> Result<(), String> { mouse(0x0800, 0, 0, (-dy) as u32) }
    pub fn volume_set(percent: i32) -> Result<(), String> {
        for _ in 0..50 { key_event(0xAE, true, false, false)?; key_event(0xAE, false, false, false)?; }
        for _ in 0..(percent.clamp(0, 100) / 2) { key_event(0xAF, true, false, false)?; key_event(0xAF, false, false, false)?; }
        Ok(())
    }
    pub fn type_text(text: &str) -> Result<(), String> {
        for ch in text.chars() {
            match ch {
                '\n' => { key_event(13, true, false, false)?; key_event(13, false, false, false)?; }
                '\t' => { key_event(9, true, false, false)?; key_event(9, false, false, false)?; }
                _ => {
                    let mut buf = [0u16; 2];
                    for &u in ch.encode_utf16(&mut buf).iter() {
                        key_event(u, true, true, false)?;
                        key_event(u, false, true, false)?;
                    }
                }
            }
        }
        Ok(())
    }
    pub fn key_codes(codes: &[u16], ext: &[bool]) -> Result<(), String> {
        let mut down: Vec<(u16, bool)> = Vec::new();
        let mut result = Ok(());
        for (i, &c) in codes.iter().enumerate() {
            let e = ext.get(i).copied().unwrap_or(false);
            match key_event(c, true, false, e) {
                Ok(()) => down.push((c, e)),
                Err(err) => { result = Err(err); break; }
            }
        }
        for &(c, e) in down.iter().rev() { let _ = key_event(c, false, false, e); }
        result
    }
    pub struct WinInfo {
        pub id: u64, pub title: String, pub class: String, pub pid: u32,
        pub minimized: bool, pub maximized: bool, pub foreground: bool, pub rect: Rect,
    }
    fn wide(h: Hwnd, class: bool) -> String {
        let mut buf = [0u16; 512];
        let n = unsafe {
            if class { GetClassNameW(h, buf.as_mut_ptr(), 512) }
            else { GetWindowTextW(h, buf.as_mut_ptr(), 512) }
        };
        if n <= 0 { return String::new(); }
        String::from_utf16_lossy(&buf[..n as usize])
    }
    extern "system" fn enum_cb(h: Hwnd, lp: isize) -> i32 {
        unsafe {
            if IsWindowVisible(h) == 0 || GetWindowTextLengthW(h) == 0 { return 1; }
            let out = &mut *(lp as *mut Vec<WinInfo>);
            let mut rect = Rect::default();
            GetWindowRect(h, &mut rect);
            let mut pid = 0u32;
            GetWindowThreadProcessId(h, &mut pid);
            out.push(WinInfo {
                id: h as u64, title: wide(h, false), class: wide(h, true), pid,
                minimized: IsIconic(h) != 0, maximized: IsZoomed(h) != 0,
                foreground: h == GetForegroundWindow(), rect,
            });
        }
        1
    }
    pub fn windows() -> Vec<WinInfo> {
        let mut out: Vec<WinInfo> = Vec::new();
        unsafe { EnumWindows(enum_cb, &mut out as *mut _ as isize) };
        out
    }
    pub fn close_window(id: u64) { unsafe { PostMessageW(id as Hwnd, 0x0010, 0, 0) }; }
    pub fn window_action(kind: &str, id: u64) {
        let h = id as Hwnd;
        unsafe {
            match kind {
                "focus" => { SetForegroundWindow(h); }
                "minimize" => { ShowWindow(h, 6); }
                "maximize" => { ShowWindow(h, 3); SetForegroundWindow(h); }
                _ => { ShowWindow(h, 9); SetForegroundWindow(h); }
            }
        }
    }
    pub fn power(kind: &str) -> Result<(), String> {
        unsafe {
            match kind {
                "lock" => { LockWorkStation(); Ok(()) }
                "sleep" => { SetSuspendState(0, 0, 0); Ok(()) }
                _ => Err(format!("Unknown power action: {kind}")),
            }
        }
    }
    // GDI capture of a source rect, nearest-neighbour scaled to out_w.
    // Returns (bgra_bytes, out_w, out_h, capture_ms).
    pub fn capture(sx: i32, sy: i32, sw: i32, sh: i32, out_w: i32)
        -> Result<(Vec<u8>, i32, i32, f64), String> {
        let t0 = Instant::now();
        unsafe {
            let screen_dc = GetDC(std::ptr::null_mut());
            if screen_dc.is_null() { return Err("GetDC failed".into()); }
            let mem = CreateCompatibleDC(screen_dc);
            let bmp = CreateCompatibleBitmap(screen_dc, sw, sh);
            if mem.is_null() || bmp.is_null() {
                if !mem.is_null() { DeleteDC(mem); }
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Err("capture bitmap failed".into());
            }
            let old = SelectObject(mem, bmp);
            // SRCCOPY | CAPTUREBLT (include layered windows like Rocky's bar)
            let ok = BitBlt(mem, 0, 0, sw, sh, screen_dc, sx, sy, 0x40CC_0020);
            let mut raw = vec![0u8; (sw * sh * 4) as usize];
            let mut info = [0u8; 40]; // BITMAPINFOHEADER
            info[0..4].copy_from_slice(&40u32.to_le_bytes());
            info[4..8].copy_from_slice(&sw.to_le_bytes());
            info[8..12].copy_from_slice(&(-sh).to_le_bytes()); // top-down
            info[12..14].copy_from_slice(&1u16.to_le_bytes());
            info[14..16].copy_from_slice(&32u16.to_le_bytes());
            let lines = if ok != 0 {
                GetDIBits(mem, bmp, 0, sh as u32, raw.as_mut_ptr(), info.as_mut_ptr(), 0)
            } else { 0 };
            SelectObject(mem, old);
            DeleteObject(bmp);
            DeleteDC(mem);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            if lines == 0 { return Err("BitBlt/GetDIBits failed".into()); }
            for px in raw.chunks_exact_mut(4) { px[3] = 255; } // GDI alpha is 0
            let out_w = out_w.clamp(16, 4096);
            let out_h = ((sh as f64 * out_w as f64 / sw as f64).round() as i32).max(1);
            if out_w == sw && out_h == sh {
                return Ok((raw, sw, sh, t0.elapsed().as_secs_f64() * 1000.0));
            }
            let mut out = vec![0u8; (out_w * out_h * 4) as usize];
            for y in 0..out_h {
                let src_y = (y as i64 * sh as i64 / out_h as i64) as usize;
                for x in 0..out_w {
                    let src_x = (x as i64 * sw as i64 / out_w as i64) as usize;
                    let si = (src_y * sw as usize + src_x) * 4;
                    let di = (y as usize * out_w as usize + x as usize) * 4;
                    out[di..di + 4].copy_from_slice(&raw[si..si + 4]);
                }
            }
            Ok((out, out_w, out_h, t0.elapsed().as_secs_f64() * 1000.0))
        }
    }
}

fn main() {
    #[cfg(windows)] win::init();
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() { continue; }
        let id = get_num(&line, "id").unwrap_or(0.0) as i64;
        let cmd = get_str(&line, "cmd").unwrap_or_default();
        let t0 = Instant::now();
        let resp = handle(&line, &cmd, id, &mut out);
        if let Some(mut r) = resp {
            // inject timing before closing brace
            if r.ends_with('}') {
                r.truncate(r.len() - 1);
                r.push_str(&format!(",\"ms\":{:.2}}}", t0.elapsed().as_secs_f64() * 1000.0));
            }
            let _ = writeln!(out, "{}", r);
            let _ = out.flush();
        }
    }
}

fn err(id: i64, e: &str) -> Option<String> {
    Some(format!("{{\"id\":{},\"ok\":false,\"error\":\"{}\"}}", id, esc(e)))
}
fn ok(id: i64, extra: &str) -> Option<String> {
    Some(format!("{{\"id\":{},\"ok\":true{}}}", id, extra))
}

#[cfg(not(windows))]
fn handle(line: &str, cmd: &str, id: i64, _out: &mut impl Write) -> Option<String> {
    let _ = line;
    if cmd == "ping" {
        return ok(id, ",\"engine\":\"rocky-rust-hands\",\"version\":\"0.1.0\",\"platform\":\"non-windows-stub\"");
    }
    err(id, "Rust hands needs Windows")
}

#[cfg(windows)]
fn handle(line: &str, cmd: &str, id: i64, out: &mut impl Write) -> Option<String> {
    let num = |k: &str| get_num(line, k).unwrap_or(0.0) as i32;
    match cmd {
        "ping" => ok(id, &format!(
            ",\"engine\":\"rocky-rust-hands\",\"version\":\"0.1.0\",\"pid\":{},\"ram_mb\":{:.1}",
            win::pid(), win::working_set_mb())),
        "stats" => ok(id, &format!(",\"pid\":{},\"ram_mb\":{:.1}", win::pid(), win::working_set_mb())),
        "cursor" => { let (x, y) = win::cursor(); ok(id, &format!(",\"x\":{},\"y\":{}", x, y)) }
        "last_input" => match win::last_input_age_ms() {
            Some(age) => ok(id, &format!(",\"age_ms\":{}", age)),
            None => err(id, "GetLastInputInfo failed"),
        },
        "move" => match win::move_to(num("x"), num("y")) {
            Ok(()) => ok(id, ""), Err(e) => err(id, &e),
        },
        "click" => {
            let right = get_str(line, "button").as_deref() == Some("right");
            match win::click(num("x"), num("y"), right, num("count")) {
                Ok(restored) => ok(id, &format!(",\"cursor_restored\":{}", restored)),
                Err(e) => err(id, &e),
            }
        }
        "drag" => {
            let flat = get_arr(line, "points");
            let pts: Vec<(i32, i32)> = flat.chunks_exact(2)
                .map(|c| (c[0] as i32, c[1] as i32)).collect();
            match win::drag(&pts) { Ok(()) => ok(id, ""), Err(e) => err(id, &e) }
        }
        "volume_set" => match win::volume_set(num("percent")) {
            Ok(()) => ok(id, ""), Err(e) => err(id, &e),
        },
        "scroll" => match win::scroll(num("dy")) {
            Ok(()) => ok(id, ""), Err(e) => err(id, &e),
        },
        "type" => {
            let bytes = b64decode(&get_str(line, "text_b64").unwrap_or_default());
            match String::from_utf8(bytes) {
                Ok(text) => match win::type_text(&text) {
                    Ok(()) => ok(id, ""), Err(e) => err(id, &e),
                },
                Err(_) => err(id, "text not utf8"),
            }
        }
        "key" => {
            let codes: Vec<u16> = get_arr(line, "codes").iter().map(|v| *v as u16).collect();
            let ext: Vec<bool> = get_arr(line, "ext").iter().map(|v| *v != 0.0).collect();
            if codes.is_empty() { return err(id, "no key codes"); }
            match win::key_codes(&codes, &ext) {
                Ok(()) => ok(id, ""), Err(e) => err(id, &e),
            }
        }
        "windows" => {
            let wins = win::windows();
            let items: Vec<String> = wins.iter().map(|w| format!(
                "{{\"id\":\"{}\",\"title\":\"{}\",\"className\":\"{}\",\"pid\":{},\"app\":\"\",\"visible\":true,\"minimized\":{},\"maximized\":{},\"foreground\":{},\"bounds\":{{\"x\":{},\"y\":{},\"width\":{},\"height\":{}}}}}",
                w.id, esc(&w.title), esc(&w.class), w.pid, w.minimized, w.maximized,
                w.foreground, w.rect.l, w.rect.t, w.rect.r - w.rect.l, w.rect.b - w.rect.t
            )).collect();
            ok(id, &format!(",\"windows\":[{}]", items.join(",")))
        }
        "close_window" => {
            let wid: u64 = get_str(line, "window_id").and_then(|s| s.parse().ok()).unwrap_or(0);
            win::close_window(wid);
            ok(id, "")
        }
        "window_action" => {
            let wid: u64 = get_str(line, "window_id").and_then(|s| s.parse().ok()).unwrap_or(0);
            win::window_action(&get_str(line, "kind").unwrap_or_default(), wid);
            ok(id, "")
        }
        "power" => match win::power(&get_str(line, "kind").unwrap_or_default()) {
            Ok(()) => ok(id, ""), Err(e) => err(id, &e),
        },
        "capture" => {
            let (sw, sh) = win::screen();
            let (mut sx, mut sy, mut cw, mut ch) = (0, 0, sw, sh);
            if get_num(line, "crop_w").unwrap_or(0.0) > 0.0 {
                sx = num("crop_x").clamp(0, sw - 1);
                sy = num("crop_y").clamp(0, sh - 1);
                cw = num("crop_w").clamp(1, sw - sx);
                ch = num("crop_h").clamp(1, sh - sy);
            }
            let out_w = if num("width") > 0 { num("width") } else { cw };
            match win::capture(sx, sy, cw, ch, out_w) {
                Ok((bytes, w, h, cap_ms)) => {
                    let header = format!(
                        "{{\"id\":{},\"ok\":true,\"width\":{},\"height\":{},\"screen_width\":{},\"screen_height\":{},\"bytes\":{},\"capture_ms\":{:.2}}}",
                        id, w, h, sw, sh, bytes.len(), cap_ms);
                    let _ = writeln!(out, "{}", header);
                    let _ = out.write_all(&bytes);
                    let _ = out.flush();
                    None // already written (header + raw frame)
                }
                Err(e) => err(id, &e),
            }
        }
        _ => err(id, &format!("unknown cmd {cmd}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn drag_expands_and_keeps_corners() {
        let pts = expand_drag(&[(0, 0), (100, 0), (100, 50)], 8.0);
        assert_eq!(pts.first(), Some(&(0, 0)));
        assert!(pts.contains(&(100, 0)));
        assert_eq!(pts.last(), Some(&(100, 50)));
        for w in pts.windows(2) {
            assert!(((w[1].0 - w[0].0) as f64).hypot((w[1].1 - w[0].1) as f64) <= 8.01);
        }
    }
    #[test]
    fn b64_roundtrip_text() {
        assert_eq!(b64decode("aGVsbG8gbWFjaGE="), b"hello macha");
        assert_eq!(b64decode(""), Vec::<u8>::new());
    }
    #[test]
    fn json_helpers() {
        let s = r#"{"id":7,"cmd":"click","x":330,"y":-5,"points":[1,2,3,4]}"#;
        assert_eq!(get_str(s, "cmd").as_deref(), Some("click"));
        assert_eq!(get_num(s, "x"), Some(330.0));
        assert_eq!(get_num(s, "y"), Some(-5.0));
        assert_eq!(get_arr(s, "points"), vec![1.0, 2.0, 3.0, 4.0]);
        assert_eq!(esc("a\"b\\c"), "a\\\"b\\\\c");
    }
}
