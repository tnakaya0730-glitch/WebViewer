//! Ctrl-C handling without C build dependencies: the console control handler
//! (Windows) or `signal(SIGINT)` (Unix) sets the cancellation flag on the first press;
//! the pipelines observe it, remove their `.partial` outputs and the CLI exits with 130.
//! A second press terminates the process immediately with exit code 130, so Ctrl-C can
//! never be trapped by a long step that does not poll the token.
#![allow(unsafe_code)]

use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

use optimizer_core::CancelToken;

static TOKEN: OnceLock<CancelToken> = OnceLock::new();
static PRESSED: AtomicBool = AtomicBool::new(false);

/// Exit code for an interrupted run (128 + SIGINT).
pub const EXIT_INTERRUPTED: i32 = 130;

fn trigger() {
    if PRESSED.swap(true, Ordering::SeqCst) {
        platform::terminate();
    }
    if let Some(token) = TOKEN.get() {
        token.cancel();
    }
}

#[cfg(windows)]
mod platform {
    type Handler = Option<unsafe extern "system" fn(u32) -> i32>;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetConsoleCtrlHandler(handler: Handler, add: i32) -> i32;
        fn ExitProcess(code: u32) -> !;
    }

    unsafe extern "system" fn on_control(event: u32) -> i32 {
        // CTRL_C_EVENT (0) and CTRL_BREAK_EVENT (1): cancel instead of terminating.
        if event <= 1 {
            super::trigger();
            1
        } else {
            0
        }
    }

    pub fn install() {
        // SAFETY: registers a handler that only touches atomics (or exits the process).
        unsafe {
            SetConsoleCtrlHandler(Some(on_control), 1);
        }
    }

    pub fn terminate() -> ! {
        // SAFETY: ExitProcess never returns; the handler runs on its own console thread.
        unsafe { ExitProcess(super::EXIT_INTERRUPTED as u32) }
    }
}

#[cfg(unix)]
mod platform {
    const SIGINT: i32 = 2;
    const SIGTERM: i32 = 15;

    unsafe extern "C" {
        fn signal(signum: i32, handler: usize) -> usize;
        fn _exit(code: i32) -> !;
    }

    extern "C" fn on_signal(_: i32) {
        super::trigger();
    }

    pub fn install() {
        // SAFETY: the handler only stores to atomics or calls `_exit`, both async-signal-safe.
        unsafe {
            signal(SIGINT, on_signal as extern "C" fn(i32) as usize);
            signal(SIGTERM, on_signal as extern "C" fn(i32) as usize);
        }
    }

    pub fn terminate() -> ! {
        // SAFETY: `_exit` is async-signal-safe and never returns.
        unsafe { _exit(super::EXIT_INTERRUPTED) }
    }
}

#[cfg(not(any(windows, unix)))]
mod platform {
    pub fn install() {}

    pub fn terminate() -> ! {
        std::process::exit(super::EXIT_INTERRUPTED)
    }
}

/// Routes Ctrl-C to `token`; a second Ctrl-C exits immediately with code 130.
pub fn install(token: CancelToken) {
    if TOKEN.set(token).is_ok() {
        platform::install();
    }
}
