//! A bare binary has no bundle, so macOS names it after the file in the menu bar and the Dock.
//! Embedding an `Info.plist` section gives it a bundle name without an `.app`. It must not carry
//! a `CFBundleIdentifier`: gpui takes one as proof of a real bundle and calls UserNotifications,
//! which aborts the process outside an `.app`.
fn main() {
    println!("cargo:rerun-if-changed=macos/Info.plist");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let manifest = std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets the manifest dir");
        println!(
            "cargo:rustc-link-arg-bins=-Wl,-sectcreate,__TEXT,__info_plist,{manifest}/macos/Info.plist"
        );
    }
}
