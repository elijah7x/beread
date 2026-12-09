fn main() {
    println!("cargo:rerun-if-env-changed=BEREAD_BUILD_NUMBER");
    let build_number = std::env::var("BEREAD_BUILD_NUMBER")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    println!("cargo:rustc-env=BEREAD_BUILD_NUMBER={build_number}");

    tauri_build::build()
}
