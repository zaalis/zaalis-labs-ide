//! zaalis-computerd: the native Windows desktop engine (lot 3).
//!
//! One long-lived process, JSON lines on stdin/stdout, with the actions and
//! the answers of the PowerShell bridge (`src/runtime/windows-computer.js`),
//! minus the ~0.43 s it spends starting PowerShell and compiling C# for every
//! action. Node (`src/runtime/windows-computerd.js`) keeps every protection:
//! permissions, sensitive targets, password fields and the stop live there or
//! are carried by the request (`guard`), exactly as with PowerShell.
//!
//! ```text
//! request  {"id":1,"action":{...}}
//! answer   {"id":1,"result":{...}}
//! cancel   {"cancel":1}
//! ```
//!
//! `unsafe` is allowed in this crate only: the Win32, COM and WinRT calls
//! below cannot be made without it. The rest of the workspace denies it.
#![allow(unsafe_code)]

mod png;
mod resample;

#[cfg(windows)]
mod win;

fn main() {
    #[cfg(windows)]
    win::run();
    #[cfg(not(windows))]
    {
        eprintln!("zaalis-computerd: Windows only");
        std::process::exit(2);
    }
}
