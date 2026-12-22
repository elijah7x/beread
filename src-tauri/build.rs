fn read_bundle_version_from_tauri_conf() -> Option<u64> {
    let manifest_dir = std::env::var_os("CARGO_MANIFEST_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    let contents = std::fs::read_to_string(manifest_dir.join("tauri.conf.json")).ok()?;
    parse_bundle_version(&contents)
}

fn parse_bundle_version(contents: &str) -> Option<u64> {
    let key = "\"bundleVersion\"";
    let mut search = contents;
    while let Some(pos) = search.find(key) {
        let after_key = &search[pos + key.len()..];
        if let Some(after_colon) = after_key.trim_start().strip_prefix(':') {
            if let Some(after_quote) = after_colon.trim_start().strip_prefix('"') {
                if let Some((raw_value, _)) = after_quote.split_once('"') {
                    let trimmed = raw_value.trim();
                    if !trimmed.is_empty() {
                        if let Ok(parsed) = trimmed.parse::<u64>() {
                            return Some(parsed);
                        }
                    }
                }
            }
        }
        search = after_key;
    }
    None
}

fn main() {
    println!("cargo:rerun-if-env-changed=BEREAD_BUILD_NUMBER");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    let build_number = std::env::var("BEREAD_BUILD_NUMBER")
        .ok()
        .and_then(|s| {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                trimmed.parse::<u64>().ok()
            }
        })
        .or_else(read_bundle_version_from_tauri_conf)
        .unwrap_or(0);
    println!("cargo:rustc-env=BEREAD_BUILD_NUMBER={build_number}");

    tauri_build::build()
}
