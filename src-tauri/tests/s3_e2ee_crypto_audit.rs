use std::io::{self, Read, Write};

use beread_lib::s3_crypto::*;
use chacha20poly1305::{aead::{Aead, Payload}, ChaCha20Poly1305, KeyInit, Nonce};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};

const VAULT: &str = "audit-vault";
const BLOB: &str = "audit-blob";
const DEVICE: &str = "audit-device";
const HEADER: usize = 24;
const TAG: usize = 16;

fn keys() -> VaultCryptoKeys {
    derive_vault_keys(&VaultMasterKey::from_bytes([42; 32]), VAULT).unwrap()
}

struct ShortReader<'a> { bytes: &'a [u8], limit: usize }
impl Read for ShortReader<'_> {
    fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
        let n = dst.len().min(self.bytes.len()).min(self.limit);
        dst[..n].copy_from_slice(&self.bytes[..n]);
        self.bytes = &self.bytes[n..];
        Ok(n)
    }
}
#[derive(Default)]
struct ShortWriter { bytes: Vec<u8>, limit: usize }
impl Write for ShortWriter {
    fn write(&mut self, src: &[u8]) -> io::Result<usize> {
        let n = src.len().min(self.limit);
        self.bytes.extend_from_slice(&src[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> { Ok(()) }
}
fn reader(bytes: &[u8], limit: usize) -> ShortReader<'_> { ShortReader { bytes, limit } }
fn writer(limit: usize) -> ShortWriter { ShortWriter { bytes: Vec::new(), limit } }
fn data(len: usize) -> Vec<u8> { (0..len).map(|i| ((i * 37 + i / 251) % 256) as u8).collect() }
fn sha_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn production_argon2_and_envelope_tampering() {
    let vmk = VaultMasterKey::from_bytes([17; 32]);
    let params = Argon2ParamsDto::default();
    assert_eq!((params.m_cost_kib, params.t_cost, params.p_cost), (65_536, 3, 4));
    let password = "correct horse battery staple";
    let envelope = wrap_vmk_with_passphrase(&vmk, VAULT, password, params, 1).unwrap();
    assert_eq!(unwrap_vmk_with_passphrase(&envelope, VAULT, password).unwrap().as_bytes(), vmk.as_bytes());

    for bad in [
        Argon2ParamsDto { m_cost_kib: 4095, t_cost: 1, p_cost: 1 },
        Argon2ParamsDto { m_cost_kib: 262145, t_cost: 1, p_cost: 1 },
        Argon2ParamsDto { m_cost_kib: 4096, t_cost: 0, p_cost: 1 },
        Argon2ParamsDto { m_cost_kib: 4096, t_cost: 1, p_cost: 0 },
        Argon2ParamsDto { m_cost_kib: 4096, t_cost: 1, p_cost: 9 },
    ] {
        assert_eq!(wrap_vmk_with_passphrase(&vmk, VAULT, password, bad, 1).unwrap_err().kind, CryptoErrorKind::InvalidParams);
        let mut changed = envelope.clone();
        changed.argon2 = Some(bad);
        assert_eq!(unwrap_vmk_with_passphrase(&changed, VAULT, password).unwrap_err().kind, CryptoErrorKind::InvalidParams);
    }
    for (field, value, expected) in [
        ("slot", serde_json::json!("recovery"), CryptoErrorKind::InvalidParams),
        ("kdf", serde_json::json!("hkdf-sha256"), CryptoErrorKind::InvalidParams),
        ("argon2", serde_json::json!({"mCostKib":4096,"tCost":1,"pCost":1}), CryptoErrorKind::AuthFailed),
    ] {
        let mut json = serde_json::to_value(&envelope).unwrap();
        json[field] = value;
        let changed: KeyEnvelopeV2 = serde_json::from_value(json).unwrap();
        assert_eq!(changed.wrapped_vmk_b64, envelope.wrapped_vmk_b64);
        assert_eq!(unwrap_vmk_with_passphrase(&changed, VAULT, password).unwrap_err().kind, expected, "{field}");
    }
}

#[test]
fn streaming_short_io_all_boundaries() {
    let keys = keys();
    for len in [0, 1, 65_535, 65_536, 65_537, 131_072, 131_073, 300 * 1024] {
        let plain = data(len);
        for limit in [1, 7, 257, 4096, 65_537] {
            let mut encrypted = writer(limit);
            let n = encrypt_blob_stream(&keys, VAULT, BLOB, reader(&plain, limit), &mut encrypted).unwrap();
            assert_eq!(n as usize, encrypted_blob_len(len), "len={len}, limit={limit}");
            assert_eq!(encrypted.bytes.len(), encrypted_blob_len(len));
            let mut decrypted = writer(limit);
            let digest = decrypt_blob_stream(&keys, VAULT, BLOB, reader(&encrypted.bytes, limit), &mut decrypted).unwrap();
            assert_eq!(decrypted.bytes, plain, "len={len}, limit={limit}");
            assert_eq!(digest, sha_hex(&plain));
        }
    }
}

fn assert_tamper(keys: &VaultCryptoKeys, vault: &str, blob: &str, bytes: &[u8], case: &str) {
    let mut out = writer(257);
    let err = decrypt_blob_stream(keys, vault, blob, reader(bytes, 7), &mut out).expect_err(case);
    assert_eq!(err.kind, CryptoErrorKind::TamperDetected, "{case}: {err}");
    assert!(!err.message.is_empty(), "{case} must report an error");
}

// Produce a valid empty last-chunk tag for the same header and next chunk index.
fn empty_final_tag(keys: &VaultCryptoKeys, header: &[u8], index: u64) -> Vec<u8> {
    let mut key = [0u8; 32];
    Hkdf::<Sha256>::new(Some(&header[4..20]), &keys.k_blob_enc)
        .expand(b"beread-s3-v2:blob-stream-key", &mut key).unwrap();
    let cipher = ChaCha20Poly1305::new_from_slice(&key).unwrap();
    let mut nonce = [0u8; 12];
    nonce[3..11].copy_from_slice(&index.to_be_bytes());
    nonce[11] = 1;
    let mut aad = b"beread-blob-v2\0".to_vec();
    aad.extend_from_slice(VAULT.as_bytes()); aad.push(0);
    aad.extend_from_slice(BLOB.as_bytes()); aad.push(0); aad.extend_from_slice(header);
    cipher.encrypt(Nonce::from_slice(&nonce), Payload { msg: &[], aad: &aad }).unwrap()
}

#[test]
fn stream_rejects_chunk_reordering_truncation_and_substitution() {
    let keys = keys();
    let chunk = STREAM_CHUNK_BYTES + TAG;
    // Three complete ciphertext chunks: the first two are non-final, the last is final.
    let ct = encrypt_blob_bytes(&keys, VAULT, BLOB, &data(3 * STREAM_CHUNK_BYTES)).unwrap();
    let mut swapped = ct.clone();
    swapped[HEADER..HEADER + chunk].copy_from_slice(&ct[HEADER + chunk..HEADER + 2 * chunk]);
    swapped[HEADER + chunk..HEADER + 2 * chunk].copy_from_slice(&ct[HEADER..HEADER + chunk]);
    assert_tamper(&keys, VAULT, BLOB, &swapped, "swapped chunks");
    let mut deleted = ct.clone(); deleted.drain(HEADER + chunk..HEADER + 2 * chunk);
    assert_tamper(&keys, VAULT, BLOB, &deleted, "deleted middle chunk");
    assert_tamper(&keys, VAULT, BLOB, &ct[..ct.len() - chunk], "truncated final full chunk");
    let mut appended = ct.clone(); appended.push(0);
    assert_tamper(&keys, VAULT, BLOB, &appended, "trailing byte");
    let mut extra = ct.clone(); extra.extend_from_slice(&empty_final_tag(&keys, &ct[..HEADER], 3));
    assert_tamper(&keys, VAULT, BLOB, &extra, "appended authenticated empty final chunk");
    for i in 0..HEADER {
        let mut corrupt = ct.clone(); corrupt[i] ^= 1;
        assert_tamper(&keys, VAULT, BLOB, &corrupt, &format!("header byte {i}"));
    }
    assert_tamper(&keys, "another-vault", BLOB, &ct, "cross vault");
    assert_tamper(&keys, VAULT, "another-blob", &ct, "cross blob");
}

// Envelope ciphertext uses unpadded base64url; calculate its decoded length independently.
fn decoded_b64url_len(value: &str) -> usize {
    assert!(value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    assert_ne!(value.len() % 4, 1);
    value.len() / 4 * 3 + match value.len() % 4 { 2 => 1, 3 => 2, _ => 0 }
}

#[test]
fn manifest_padding_boundaries_and_identity_binding() {
    let keys = keys();
    for (len, padded) in [(0,4096), (4091,4096), (4092,4096), (4093,8192), (8188,8192), (8189,12288)] {
        let plain = data(len);
        let env = encrypt_manifest_json(&keys, VAULT, DEVICE, &plain).unwrap();
        assert_eq!(decoded_b64url_len(&env.ciphertext_b64), padded + TAG);
        assert_eq!(decrypt_manifest_json(&keys, VAULT, DEVICE, &env).unwrap(), plain);
        for (vault, device) in [("other-vault", DEVICE), (VAULT, "other-device")] {
            assert_eq!(decrypt_manifest_json(&keys, vault, device, &env).unwrap_err().kind, CryptoErrorKind::TamperDetected);
            let mut spoofed = env.clone();
            spoofed.vault_id = vault.into(); spoofed.device_id = device.into();
            assert_eq!(decrypt_manifest_json(&keys, vault, device, &spoofed).unwrap_err().kind, CryptoErrorKind::TamperDetected);
        }
        let mut old = env.clone(); old.schema_version = 1;
        assert_eq!(decrypt_manifest_json(&keys, VAULT, DEVICE, &old).unwrap_err().kind, CryptoErrorKind::DowngradeDetected);
    }
}

#[test]
fn recovery_key_accepts_formatting_variations() {
    let (formatted, expected) = generate_recovery_key().unwrap();
    let payload: String = formatted.chars().filter(|c| *c != '-').skip(4).collect();
    assert_eq!(payload.len(), 52);
    let mixed: String = payload.chars().enumerate().map(|(i, c)| if i % 2 == 0 { c.to_ascii_lowercase() } else { c }).collect();
    let tolerant = format!("  bRk2 -- {} -- {}  ", &mixed[..26], &mixed[26..]);
    assert_eq!(&*parse_recovery_key(&tolerant).unwrap(), &*expected);
}

#[test]
fn recovery_key_rejects_invalid_and_noncanonical_payloads() {
    let (formatted, _) = generate_recovery_key().unwrap();
    let payload: String = formatted.chars().filter(|c| *c != '-').skip(4).collect();
    let mut invalid = vec![payload[..51].to_owned(), format!("{payload}A")];
    for bad in ['0', '1', '8', '9'] {
        let mut value = payload.clone(); value.replace_range(10..11, &bad.to_string()); invalid.push(value);
    }
    // The canonical final symbol is A or Q; changing its low four bits preserves
    // the 256 decoded bits while making the representation non-canonical.
    let mut canary = payload.clone();
    let polluted = if &payload[51..] == "A" { "B" } else { "R" };
    canary.replace_range(51..52, polluted); invalid.push(canary);
    for value in invalid {
        assert_eq!(parse_recovery_key(&format!("BRK2-{value}")).unwrap_err().kind, CryptoErrorKind::InvalidRecoveryKey, "{value}");
    }
}
