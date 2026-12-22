//! Pure-Rust S3 Sync v2 End-to-End Encryption (E2EE) cryptographic primitives.
//!
//! Self-contained module with no reverse dependency on `s3_sync.rs`.
//! Provides:
//! - Vault Master Key (VMK) generation, HKDF-SHA256 subkey derivation, and zeroize-on-drop hygiene
//! - Dual VMK wrapping: Argon2id passphrase envelope + RFC 4648 Base32 recovery key (`BRK2-...`) envelope
//! - Vault header HMAC-SHA256 authentication and encrypted vault display names
//! - HMAC-derived opaque blob IDs and BRB2 64 KiB chunked streaming AEAD (ChaCha20-Poly1305)
//! - 4096-byte padded manifest AEAD envelopes (XChaCha20-Poly1305)
//! - Local device wrapping for cached VMKs

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use std::io::{Cursor, Read, Write};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

// ============================================================================
// Public Protocol Constants
// ============================================================================

pub const SYNC_SCHEMA_VERSION_V2: u32 = 2;
pub const CIPHER_SUITE_V2: &str = "xchacha20poly1305-stream64k-hkdfsha256";
pub const STREAM_CHUNK_BYTES: usize = 65_536;
pub const STREAM_MAGIC: &[u8; 4] = b"BRB2";
pub const RECOVERY_KEY_PREFIX: &str = "BRK2-";

// Internal protocol constants
const AEAD_TAG_BYTES: usize = 16;
const XNONCE_BYTES: usize = 24;
const SALT_BYTES: usize = 16;
const STREAM_FILE_NONCE_BYTES: usize = 16;
const STREAM_HEADER_BYTES: usize = 4 + STREAM_FILE_NONCE_BYTES + 4;
const STREAM_MAX_CIPHERTEXT_CHUNK_BYTES: usize = STREAM_CHUNK_BYTES + AEAD_TAG_BYTES;
const MANIFEST_PAD_BLOCK_BYTES: usize = 4_096;

const ARGON2_MIN_M_COST_KIB: u32 = 4_096;
const ARGON2_MAX_M_COST_KIB: u32 = 262_144;
const ARGON2_MIN_T_COST: u32 = 1;
const ARGON2_MAX_T_COST: u32 = 10;
const ARGON2_MIN_P_COST: u32 = 1;
const ARGON2_MAX_P_COST: u32 = 8;

const MIN_PASSPHRASE_CHARS: usize = 8;
const RECOVERY_KEY_BASE32_LEN: usize = 52;

const HKDF_INFO_BLOB_ID: &[u8] = b"beread-s3-v2:blob-id";
const HKDF_INFO_BLOB_ENC: &[u8] = b"beread-s3-v2:blob-enc";
const HKDF_INFO_MANIFEST_ENC: &[u8] = b"beread-s3-v2:manifest-enc";
const HKDF_INFO_VAULT_HEADER_MAC: &[u8] = b"beread-s3-v2:vault-header-mac";
const HKDF_INFO_RECOVERY_KEK: &[u8] = b"beread-s3-v2:recovery-kek";
const HKDF_INFO_BLOB_STREAM_KEY: &[u8] = b"beread-s3-v2:blob-stream-key";

const KEY_SLOT_PASSPHRASE: &str = "passphrase";
const KEY_SLOT_RECOVERY: &str = "recovery";
const KDF_ARGON2ID: &str = "argon2id";
const KDF_HKDF_SHA256: &str = "hkdf-sha256";

// ============================================================================
// Public Enums, Errors & Serde DTOs
// ============================================================================

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum S3EncryptionMode {
    #[default]
    Standard,
    E2ee,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum S3RemoteEncryptionState {
    #[default]
    None,
    StandardV1,
    E2eeV2,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CryptoErrorKind {
    PassphraseTooShort,
    InvalidRecoveryKey,
    InvalidParams,
    AuthFailed,
    TamperDetected,
    DowngradeDetected,
    RngError,
    IoError,
}

#[derive(Debug, Clone)]
pub struct CryptoError {
    pub kind: CryptoErrorKind,
    pub message: String,
}

impl CryptoError {
    pub fn new(kind: CryptoErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

impl fmt::Display for CryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for CryptoError {}

impl From<std::io::Error> for CryptoError {
    fn from(err: std::io::Error) -> Self {
        Self::new(CryptoErrorKind::IoError, format!("I/O error: {err}"))
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Argon2ParamsDto {
    pub m_cost_kib: u32,
    pub t_cost: u32,
    pub p_cost: u32,
}

impl Default for Argon2ParamsDto {
    fn default() -> Self {
        Self {
            m_cost_kib: 65_536,
            t_cost: 3,
            p_cost: 4,
        }
    }
}

/// Fast Argon2id parameters strictly for unit/integration tests.
pub fn fast_test_argon2_params() -> Argon2ParamsDto {
    Argon2ParamsDto {
        m_cost_kib: 4_096,
        t_cost: 1,
        p_cost: 1,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeyEnvelopeV2 {
    pub schema_version: u32,
    pub vault_id: String,
    pub slot: String,
    pub kdf: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argon2: Option<Argon2ParamsDto>,
    pub salt_b64: String,
    pub nonce_b64: String,
    pub wrapped_vmk_b64: String,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedManifestEnvelopeV2 {
    pub schema_version: u32,
    pub encryption: S3EncryptionMode,
    pub vault_id: String,
    pub device_id: String,
    pub nonce_b64: String,
    pub ciphertext_b64: String,
}

// ============================================================================
// Key Material Types (Zeroized on Drop)
// ============================================================================

#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct VaultMasterKey([u8; 32]);

impl fmt::Debug for VaultMasterKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("VaultMasterKey([REDACTED])")
    }
}

impl VaultMasterKey {
    pub fn generate() -> Result<Self, CryptoError> {
        let mut bytes = Zeroizing::new([0u8; 32]);
        fill_random(&mut *bytes)?;
        Ok(Self(*bytes))
    }

    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct VaultCryptoKeys {
    pub k_blob_id: [u8; 32],
    pub k_blob_enc: [u8; 32],
    pub k_manifest: [u8; 32],
    pub k_vault_mac: [u8; 32],
}

impl fmt::Debug for VaultCryptoKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("VaultCryptoKeys([REDACTED])")
    }
}

// ============================================================================
// Internal Primitives: CSPRNG, Constant-Time Eq, HMAC-SHA256, Codecs
// ============================================================================

fn fill_random(dest: &mut [u8]) -> Result<(), CryptoError> {
    getrandom::getrandom(dest)
        .map_err(|e| CryptoError::new(CryptoErrorKind::RngError, format!("CSPRNG failed: {e}")))
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = Zeroizing::new([0u8; BLOCK_SIZE]);
    if key.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(key);
        (*key_block)[..32].copy_from_slice(&hashed);
    } else {
        (*key_block)[..key.len()].copy_from_slice(key);
    }

    let mut ipad = Zeroizing::new([0x36u8; BLOCK_SIZE]);
    let mut opad = Zeroizing::new([0x5cu8; BLOCK_SIZE]);
    for i in 0..BLOCK_SIZE {
        (*ipad)[i] ^= (*key_block)[i];
        (*opad)[i] ^= (*key_block)[i];
    }

    let mut inner = Sha256::new();
    inner.update(&*ipad);
    inner.update(data);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(&*opad);
    outer.update(inner_digest);
    let mut out = [0u8; 32];
    out.copy_from_slice(&outer.finalize());
    out
}

const B64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn b64url_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    let mut chunks = input.chunks_exact(3);
    for chunk in &mut chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(B64URL_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64URL_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        out.push(B64URL_ALPHABET[((n >> 6) & 0x3f) as usize] as char);
        out.push(B64URL_ALPHABET[(n & 0x3f) as usize] as char);
    }
    let rem = chunks.remainder();
    match rem.len() {
        1 => {
            let n = (rem[0] as u32) << 16;
            out.push(B64URL_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
            out.push(B64URL_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        }
        2 => {
            let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
            out.push(B64URL_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
            out.push(B64URL_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
            out.push(B64URL_ALPHABET[((n >> 6) & 0x3f) as usize] as char);
        }
        _ => {}
    }
    out
}

fn b64url_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

fn b64url_decode(input: &str) -> Result<Vec<u8>, CryptoError> {
    let bytes = input.as_bytes();
    let rem_len = bytes.len() % 4;
    if rem_len == 1 {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid unpadded base64url length",
        ));
    }
    let out_cap = (bytes.len() / 4) * 3 + if rem_len == 0 { 0 } else { rem_len - 1 };
    let mut out = Vec::with_capacity(out_cap);

    let mut chunks = bytes.chunks_exact(4);
    for chunk in &mut chunks {
        let a = b64url_val(chunk[0]).ok_or_else(|| {
            CryptoError::new(CryptoErrorKind::TamperDetected, "Invalid base64url character")
        })? as u32;
        let b = b64url_val(chunk[1]).ok_or_else(|| {
            CryptoError::new(CryptoErrorKind::TamperDetected, "Invalid base64url character")
        })? as u32;
        let c = b64url_val(chunk[2]).ok_or_else(|| {
            CryptoError::new(CryptoErrorKind::TamperDetected, "Invalid base64url character")
        })? as u32;
        let d = b64url_val(chunk[3]).ok_or_else(|| {
            CryptoError::new(CryptoErrorKind::TamperDetected, "Invalid base64url character")
        })? as u32;
        let n = (a << 18) | (b << 12) | (c << 6) | d;
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
    }

    let rem = chunks.remainder();
    match rem.len() {
        0 => {}
        2 => {
            let a = b64url_val(rem[0]).ok_or_else(|| {
                CryptoError::new(CryptoErrorKind::TamperDetected, "Invalid base64url character")
            })? as u32;
            let b = b64url_val(rem[1]).ok_or_else(|| {
                CryptoError::new(CryptoErrorKind::TamperDetected, "Invalid base64url character")
            })? as u32;
            if (b & 0x0f) != 0 {
                return Err(CryptoError::new(
                    CryptoErrorKind::TamperDetected,
                    "Non-canonical base64url trailing bits",
                ));
            }
            let n = (a << 18) | (b << 12);
            out.push(((n >> 16) & 0xff) as u8);
        }
        3 => {
            let a = b64url_val(rem[0]).ok_or_else(|| {
                CryptoError::new(CryptoErrorKind::TamperDetected, "Invalid base64url character")
            })? as u32;
            let b = b64url_val(rem[1]).ok_or_else(|| {
                CryptoError::new(CryptoErrorKind::TamperDetected, "Invalid base64url character")
            })? as u32;
            let c = b64url_val(rem[2]).ok_or_else(|| {
                CryptoError::new(CryptoErrorKind::TamperDetected, "Invalid base64url character")
            })? as u32;
            if (c & 0x03) != 0 {
                return Err(CryptoError::new(
                    CryptoErrorKind::TamperDetected,
                    "Non-canonical base64url trailing bits",
                ));
            }
            let n = (a << 18) | (b << 12) | (c << 6);
            out.push(((n >> 16) & 0xff) as u8);
            out.push(((n >> 8) & 0xff) as u8);
        }
        _ => unreachable!(),
    }

    Ok(out)
}

const BASE32_ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

fn base32_encode_upper_unpadded(input: &[u8]) -> String {
    let mut out = String::with_capacity((input.len() * 8).div_ceil(5));
    let mut chunks = input.chunks_exact(5);
    for c in &mut chunks {
        out.push(BASE32_ALPHABET[(c[0] >> 3) as usize] as char);
        out.push(BASE32_ALPHABET[(((c[0] & 0x07) << 2) | (c[1] >> 6)) as usize] as char);
        out.push(BASE32_ALPHABET[((c[1] >> 1) & 0x1f) as usize] as char);
        out.push(BASE32_ALPHABET[(((c[1] & 0x01) << 4) | (c[2] >> 4)) as usize] as char);
        out.push(BASE32_ALPHABET[(((c[2] & 0x0f) << 1) | (c[3] >> 7)) as usize] as char);
        out.push(BASE32_ALPHABET[((c[3] >> 2) & 0x1f) as usize] as char);
        out.push(BASE32_ALPHABET[(((c[3] & 0x03) << 3) | (c[4] >> 5)) as usize] as char);
        out.push(BASE32_ALPHABET[(c[4] & 0x1f) as usize] as char);
    }
    let rem = chunks.remainder();
    match rem.len() {
        1 => {
            out.push(BASE32_ALPHABET[(rem[0] >> 3) as usize] as char);
            out.push(BASE32_ALPHABET[((rem[0] & 0x07) << 2) as usize] as char);
        }
        2 => {
            out.push(BASE32_ALPHABET[(rem[0] >> 3) as usize] as char);
            out.push(BASE32_ALPHABET[(((rem[0] & 0x07) << 2) | (rem[1] >> 6)) as usize] as char);
            out.push(BASE32_ALPHABET[((rem[1] >> 1) & 0x1f) as usize] as char);
            out.push(BASE32_ALPHABET[((rem[1] & 0x01) << 4) as usize] as char);
        }
        3 => {
            out.push(BASE32_ALPHABET[(rem[0] >> 3) as usize] as char);
            out.push(BASE32_ALPHABET[(((rem[0] & 0x07) << 2) | (rem[1] >> 6)) as usize] as char);
            out.push(BASE32_ALPHABET[((rem[1] >> 1) & 0x1f) as usize] as char);
            out.push(BASE32_ALPHABET[(((rem[1] & 0x01) << 4) | (rem[2] >> 4)) as usize] as char);
            out.push(BASE32_ALPHABET[((rem[2] & 0x0f) << 1) as usize] as char);
        }
        4 => {
            out.push(BASE32_ALPHABET[(rem[0] >> 3) as usize] as char);
            out.push(BASE32_ALPHABET[(((rem[0] & 0x07) << 2) | (rem[1] >> 6)) as usize] as char);
            out.push(BASE32_ALPHABET[((rem[1] >> 1) & 0x1f) as usize] as char);
            out.push(BASE32_ALPHABET[(((rem[1] & 0x01) << 4) | (rem[2] >> 4)) as usize] as char);
            out.push(BASE32_ALPHABET[(((rem[2] & 0x0f) << 1) | (rem[3] >> 7)) as usize] as char);
            out.push(BASE32_ALPHABET[((rem[3] >> 2) & 0x1f) as usize] as char);
            out.push(BASE32_ALPHABET[((rem[3] & 0x03) << 3) as usize] as char);
        }
        _ => {}
    }
    out
}

fn base32_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a'),
        b'2'..=b'7' => Some(b - b'2' + 26),
        _ => None,
    }
}

fn base32_decode_unpadded(input: &str) -> Result<Vec<u8>, CryptoError> {
    let bytes = input.as_bytes();
    let rem_len = bytes.len() % 8;
    if matches!(rem_len, 1 | 3 | 6) {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidRecoveryKey,
            "Invalid Base32 length",
        ));
    }

    let mut out = Vec::with_capacity((bytes.len() * 5) / 8);
    let mut chunks = bytes.chunks_exact(8);
    for c in &mut chunks {
        let mut v = [0u8; 8];
        for i in 0..8 {
            v[i] = base32_val(c[i]).ok_or_else(|| {
                CryptoError::new(
                    CryptoErrorKind::InvalidRecoveryKey,
                    "Invalid Base32 character",
                )
            })?;
        }
        out.push((v[0] << 3) | (v[1] >> 2));
        out.push(((v[1] & 0x03) << 6) | (v[2] << 1) | (v[3] >> 4));
        out.push(((v[3] & 0x0f) << 4) | (v[4] >> 1));
        out.push(((v[4] & 0x01) << 7) | (v[5] << 2) | (v[6] >> 3));
        out.push(((v[6] & 0x07) << 5) | v[7]);
    }

    let rem = chunks.remainder();
    if !rem.is_empty() {
        let mut v = [0u8; 7];
        for (i, &b) in rem.iter().enumerate() {
            v[i] = base32_val(b).ok_or_else(|| {
                CryptoError::new(
                    CryptoErrorKind::InvalidRecoveryKey,
                    "Invalid Base32 character",
                )
            })?;
        }
        match rem.len() {
            2 => {
                if (v[1] & 0x03) != 0 {
                    return Err(CryptoError::new(
                        CryptoErrorKind::InvalidRecoveryKey,
                        "Non-zero trailing Base32 bits",
                    ));
                }
                out.push((v[0] << 3) | (v[1] >> 2));
            }
            4 => {
                if (v[3] & 0x0f) != 0 {
                    return Err(CryptoError::new(
                        CryptoErrorKind::InvalidRecoveryKey,
                        "Non-zero trailing Base32 bits",
                    ));
                }
                out.push((v[0] << 3) | (v[1] >> 2));
                out.push(((v[1] & 0x03) << 6) | (v[2] << 1) | (v[3] >> 4));
            }
            5 => {
                if (v[4] & 0x01) != 0 {
                    return Err(CryptoError::new(
                        CryptoErrorKind::InvalidRecoveryKey,
                        "Non-zero trailing Base32 bits",
                    ));
                }
                out.push((v[0] << 3) | (v[1] >> 2));
                out.push(((v[1] & 0x03) << 6) | (v[2] << 1) | (v[3] >> 4));
                out.push(((v[3] & 0x0f) << 4) | (v[4] >> 1));
            }
            7 => {
                if (v[6] & 0x07) != 0 {
                    return Err(CryptoError::new(
                        CryptoErrorKind::InvalidRecoveryKey,
                        "Non-zero trailing Base32 bits",
                    ));
                }
                out.push((v[0] << 3) | (v[1] >> 2));
                out.push(((v[1] & 0x03) << 6) | (v[2] << 1) | (v[3] >> 4));
                out.push(((v[3] & 0x0f) << 4) | (v[4] >> 1));
                out.push(((v[4] & 0x01) << 7) | (v[5] << 2) | (v[6] >> 3));
            }
            _ => unreachable!(),
        }
    }

    Ok(out)
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn hex_decode_exact_32(hex: &str) -> Result<[u8; 32], CryptoError> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidParams,
            "Expected 64-character hex SHA-256 digest",
        ));
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = hex_nibble(bytes[i * 2]).ok_or_else(|| {
            CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid hex character")
        })?;
        let lo = hex_nibble(bytes[i * 2 + 1]).ok_or_else(|| {
            CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid hex character")
        })?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}

// ============================================================================
// Validation & Domain-Binding Helpers
// ============================================================================

fn ensure_non_empty_id(value: &str, name: &str) -> Result<(), CryptoError> {
    if value.trim().is_empty() || value.contains('\0') {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidParams,
            format!("{name} must not be empty or contain NUL bytes"),
        ));
    }
    Ok(())
}

fn validate_argon2_params(params: Argon2ParamsDto) -> Result<Params, CryptoError> {
    if !(ARGON2_MIN_M_COST_KIB..=ARGON2_MAX_M_COST_KIB).contains(&params.m_cost_kib) {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidParams,
            format!(
                "Argon2id m_cost_kib {} out of allowed range {}..={}",
                params.m_cost_kib, ARGON2_MIN_M_COST_KIB, ARGON2_MAX_M_COST_KIB
            ),
        ));
    }
    if !(ARGON2_MIN_T_COST..=ARGON2_MAX_T_COST).contains(&params.t_cost) {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidParams,
            format!(
                "Argon2id t_cost {} out of allowed range {}..={}",
                params.t_cost, ARGON2_MIN_T_COST, ARGON2_MAX_T_COST
            ),
        ));
    }
    if !(ARGON2_MIN_P_COST..=ARGON2_MAX_P_COST).contains(&params.p_cost) {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidParams,
            format!(
                "Argon2id p_cost {} out of allowed range {}..={}",
                params.p_cost, ARGON2_MIN_P_COST, ARGON2_MAX_P_COST
            ),
        ));
    }
    Params::new(params.m_cost_kib, params.t_cost, params.p_cost, Some(32)).map_err(|e| {
        CryptoError::new(
            CryptoErrorKind::InvalidParams,
            format!("Invalid Argon2id parameters: {e}"),
        )
    })
}

fn derive_passphrase_kek(
    passphrase: &str,
    salt: &[u8],
    params: Argon2ParamsDto,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let argon2_params = validate_argon2_params(params)?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, argon2_params);
    let mut kek = Zeroizing::new([0u8; 32]);
    argon2
        .hash_password_into(passphrase.as_bytes(), salt, &mut *kek)
        .map_err(|e| {
            CryptoError::new(
                CryptoErrorKind::InvalidParams,
                format!("Argon2id key derivation failed: {e}"),
            )
        })?;
    Ok(kek)
}

fn build_passphrase_key_aad(vault_id: &str, params: Argon2ParamsDto, salt: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(64 + vault_id.len() + salt.len());
    aad.extend_from_slice(b"beread-key-v2");
    aad.push(0);
    aad.extend_from_slice(&(vault_id.len() as u32).to_be_bytes());
    aad.extend_from_slice(vault_id.as_bytes());
    aad.push(0);
    aad.extend_from_slice(KEY_SLOT_PASSPHRASE.as_bytes());
    aad.push(0);
    aad.extend_from_slice(KDF_ARGON2ID.as_bytes());
    aad.push(0);
    aad.extend_from_slice(&params.m_cost_kib.to_be_bytes());
    aad.extend_from_slice(&params.t_cost.to_be_bytes());
    aad.extend_from_slice(&params.p_cost.to_be_bytes());
    aad.extend_from_slice(&(salt.len() as u32).to_be_bytes());
    aad.extend_from_slice(salt);
    aad
}

fn build_recovery_key_aad(vault_id: &str, salt: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(64 + vault_id.len() + salt.len());
    aad.extend_from_slice(b"beread-key-v2");
    aad.push(0);
    aad.extend_from_slice(&(vault_id.len() as u32).to_be_bytes());
    aad.extend_from_slice(vault_id.as_bytes());
    aad.push(0);
    aad.extend_from_slice(KEY_SLOT_RECOVERY.as_bytes());
    aad.push(0);
    aad.extend_from_slice(KDF_HKDF_SHA256.as_bytes());
    aad.push(0);
    aad.extend_from_slice(&(salt.len() as u32).to_be_bytes());
    aad.extend_from_slice(salt);
    aad
}

fn build_vault_header_mac_input(
    vault_id: &str,
    schema_version: u32,
    cipher_suite: &str,
) -> Vec<u8> {
    let mut msg = Vec::with_capacity(48 + vault_id.len() + cipher_suite.len());
    msg.extend_from_slice(b"beread-vault-header-v2");
    msg.push(0);
    msg.extend_from_slice(&(vault_id.len() as u32).to_be_bytes());
    msg.extend_from_slice(vault_id.as_bytes());
    msg.push(0);
    msg.extend_from_slice(&schema_version.to_be_bytes());
    msg.push(0);
    msg.extend_from_slice(&(cipher_suite.len() as u32).to_be_bytes());
    msg.extend_from_slice(cipher_suite.as_bytes());
    msg
}

fn build_vault_name_aad(vault_id: &str) -> Vec<u8> {
    let mut aad = Vec::with_capacity(21 + vault_id.len());
    aad.extend_from_slice(b"beread-vault-name-v2\0");
    aad.extend_from_slice(vault_id.as_bytes());
    aad
}

fn build_blob_aad(vault_id: &str, blob_id: &str, header: &[u8; STREAM_HEADER_BYTES]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(16 + vault_id.len() + blob_id.len() + STREAM_HEADER_BYTES);
    aad.extend_from_slice(b"beread-blob-v2\0");
    aad.extend_from_slice(vault_id.as_bytes());
    aad.push(0);
    aad.extend_from_slice(blob_id.as_bytes());
    aad.push(0);
    aad.extend_from_slice(header);
    aad
}

fn build_manifest_aad(vault_id: &str, device_id: &str) -> Vec<u8> {
    let mut aad = Vec::with_capacity(20 + vault_id.len() + device_id.len());
    aad.extend_from_slice(b"beread-manifest-v2\0");
    aad.extend_from_slice(vault_id.as_bytes());
    aad.push(0);
    aad.extend_from_slice(device_id.as_bytes());
    aad
}

fn build_local_vmk_aad(device_id: &str, vault_id: &str) -> Vec<u8> {
    let mut aad = Vec::with_capacity(21 + device_id.len() + vault_id.len());
    aad.extend_from_slice(b"beread-local-vmk-v2\0");
    aad.extend_from_slice(device_id.as_bytes());
    aad.push(0);
    aad.extend_from_slice(vault_id.as_bytes());
    aad
}

fn stream_chunk_nonce(chunk_idx: u64, is_last: bool) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[3..11].copy_from_slice(&chunk_idx.to_be_bytes());
    nonce[11] = if is_last { 0x01 } else { 0x00 };
    nonce
}

fn read_up_to<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<usize, std::io::Error> {
    let mut total = 0;
    while total < buf.len() {
        match reader.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(total)
}

// ============================================================================
// Public Cryptographic API
// ============================================================================

/// Derives the 4 domain-separated 32-byte vault subkeys from the VMK and `vault_id`.
pub fn derive_vault_keys(
    vmk: &VaultMasterKey,
    vault_id: &str,
) -> Result<VaultCryptoKeys, CryptoError> {
    ensure_non_empty_id(vault_id, "vault_id")?;
    let hk = Hkdf::<Sha256>::new(Some(vault_id.as_bytes()), vmk.as_bytes());

    let mut k_blob_id = [0u8; 32];
    let mut k_blob_enc = [0u8; 32];
    let mut k_manifest = [0u8; 32];
    let mut k_vault_mac = [0u8; 32];

    hk.expand(HKDF_INFO_BLOB_ID, &mut k_blob_id)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "HKDF expand failed"))?;
    hk.expand(HKDF_INFO_BLOB_ENC, &mut k_blob_enc)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "HKDF expand failed"))?;
    hk.expand(HKDF_INFO_MANIFEST_ENC, &mut k_manifest)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "HKDF expand failed"))?;
    hk.expand(HKDF_INFO_VAULT_HEADER_MAC, &mut k_vault_mac)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "HKDF expand failed"))?;

    Ok(VaultCryptoKeys {
        k_blob_id,
        k_blob_enc,
        k_manifest,
        k_vault_mac,
    })
}

/// Generates a 256-bit recovery key formatted as `BRK2-XXXX-XXXX-...` (13 groups of 4 RFC 4648 Base32 chars).
pub fn generate_recovery_key() -> Result<(String, Zeroizing<[u8; 32]>), CryptoError> {
    let mut raw = Zeroizing::new([0u8; 32]);
    fill_random(&mut *raw)?;

    let encoded = Zeroizing::new(base32_encode_upper_unpadded(&*raw));
    debug_assert_eq!(encoded.len(), RECOVERY_KEY_BASE32_LEN);

    let mut formatted = String::with_capacity(RECOVERY_KEY_PREFIX.len() + 52 + 12);
    formatted.push_str(RECOVERY_KEY_PREFIX);
    for (idx, chunk) in encoded.as_bytes().chunks(4).enumerate() {
        if idx > 0 {
            formatted.push('-');
        }
        // SAFETY: `encoded` is pure ASCII Base32.
        formatted.push_str(std::str::from_utf8(chunk).expect("ASCII Base32"));
    }

    Ok((formatted, raw))
}

/// Parses a formatted recovery key (`BRK2-...`), ignoring surrounding whitespace and `-`,
/// validating case-insensitive `BRK2` prefix, exact 52-char Base32 payload, and zero trailing 4 bits.
pub fn parse_recovery_key(formatted: &str) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let trimmed = formatted.trim();
    let stripped = Zeroizing::new(
        trimmed
            .chars()
            .filter(|&c| c != '-' && !c.is_ascii_whitespace())
            .collect::<String>(),
    );
    let stripped_str = stripped.as_str();
    if stripped_str.len() < 4
        || !stripped_str.is_char_boundary(4)
        || !stripped_str[..4].eq_ignore_ascii_case("BRK2")
    {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidRecoveryKey,
            "Recovery key must start with BRK2 prefix",
        ));
    }

    let payload = &stripped_str[4..];
    if payload.len() != RECOVERY_KEY_BASE32_LEN {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidRecoveryKey,
            "Recovery key must contain exactly 52 Base32 characters",
        ));
    }

    let decoded = Zeroizing::new(base32_decode_unpadded(payload)?);
    if decoded.len() != 32 {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidRecoveryKey,
            "Decoded recovery key must be 32 bytes",
        ));
    }

    let mut out = Zeroizing::new([0u8; 32]);
    (*out).copy_from_slice(decoded.as_slice());
    Ok(out)
}

/// Validates a new user passphrase: must be non-whitespace and at least 8 Unicode scalar values.
pub fn validate_new_passphrase(passphrase: &str) -> Result<(), CryptoError> {
    if passphrase.trim().is_empty() || passphrase.chars().count() < MIN_PASSPHRASE_CHARS {
        return Err(CryptoError::new(
            CryptoErrorKind::PassphraseTooShort,
            format!("Passphrase must be at least {MIN_PASSPHRASE_CHARS} characters and not blank"),
        ));
    }
    Ok(())
}

/// Wraps a VMK into a passphrase-protected `KeyEnvelopeV2` using Argon2id + XChaCha20-Poly1305.
pub fn wrap_vmk_with_passphrase(
    vmk: &VaultMasterKey,
    vault_id: &str,
    passphrase: &str,
    params: Argon2ParamsDto,
    now_ms: u64,
) -> Result<KeyEnvelopeV2, CryptoError> {
    ensure_non_empty_id(vault_id, "vault_id")?;
    validate_new_passphrase(passphrase)?;

    let mut salt = [0u8; SALT_BYTES];
    fill_random(&mut salt)?;
    let kek = derive_passphrase_kek(passphrase, &salt, params)?;

    let mut nonce_bytes = [0u8; XNONCE_BYTES];
    fill_random(&mut nonce_bytes)?;

    let aad = build_passphrase_key_aad(vault_id, params, &salt);
    let cipher = XChaCha20Poly1305::new_from_slice(&*kek)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid KEK length"))?;
    let wrapped = cipher
        .encrypt(
            XNonce::from_slice(&nonce_bytes),
            Payload {
                msg: vmk.as_bytes(),
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Failed to wrap VMK"))?;

    Ok(KeyEnvelopeV2 {
        schema_version: SYNC_SCHEMA_VERSION_V2,
        vault_id: vault_id.to_string(),
        slot: KEY_SLOT_PASSPHRASE.to_string(),
        kdf: KDF_ARGON2ID.to_string(),
        argon2: Some(params),
        salt_b64: b64url_encode(&salt),
        nonce_b64: b64url_encode(&nonce_bytes),
        wrapped_vmk_b64: b64url_encode(&wrapped),
        updated_at_ms: now_ms,
    })
}

/// Unwraps a VMK from a passphrase `KeyEnvelopeV2`, verifying envelope metadata, Argon2 bounds, and AEAD tag.
pub fn unwrap_vmk_with_passphrase(
    envelope: &KeyEnvelopeV2,
    expected_vault_id: &str,
    passphrase: &str,
) -> Result<VaultMasterKey, CryptoError> {
    ensure_non_empty_id(expected_vault_id, "expected_vault_id")?;
    if envelope.schema_version < SYNC_SCHEMA_VERSION_V2 {
        return Err(CryptoError::new(
            CryptoErrorKind::DowngradeDetected,
            format!(
                "Key envelope schema version {} is lower than v{}",
                envelope.schema_version, SYNC_SCHEMA_VERSION_V2
            ),
        ));
    }
    if envelope.schema_version != SYNC_SCHEMA_VERSION_V2 {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidParams,
            format!(
                "Unsupported key envelope schema version {}",
                envelope.schema_version
            ),
        ));
    }
    if envelope.slot != KEY_SLOT_PASSPHRASE || envelope.kdf != KDF_ARGON2ID {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidParams,
            "Key envelope is not an Argon2id passphrase slot",
        ));
    }
    if envelope.vault_id != expected_vault_id {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Key envelope vault_id mismatch",
        ));
    }

    let params = envelope.argon2.ok_or_else(|| {
        CryptoError::new(
            CryptoErrorKind::InvalidParams,
            "Missing Argon2id parameters in passphrase envelope",
        )
    })?;
    let _ = validate_argon2_params(params)?;

    let salt = b64url_decode(&envelope.salt_b64)?;
    if salt.len() != SALT_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid salt length in passphrase envelope",
        ));
    }
    let nonce = b64url_decode(&envelope.nonce_b64)?;
    if nonce.len() != XNONCE_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid nonce length in passphrase envelope",
        ));
    }
    let wrapped = b64url_decode(&envelope.wrapped_vmk_b64)?;
    if wrapped.len() != 32 + AEAD_TAG_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid wrapped VMK length in passphrase envelope",
        ));
    }

    let kek = derive_passphrase_kek(passphrase, &salt, params)?;
    let aad = build_passphrase_key_aad(expected_vault_id, params, &salt);
    let cipher = XChaCha20Poly1305::new_from_slice(&*kek)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid KEK length"))?;
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &wrapped,
                    aad: &aad,
                },
            )
            .map_err(|_| {
                CryptoError::new(
                    CryptoErrorKind::AuthFailed,
                    "Passphrase authentication failed",
                )
            })?,
    );

    if plaintext.len() != 32 {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Unwrapped VMK has invalid length",
        ));
    }

    let mut raw = Zeroizing::new([0u8; 32]);
    (*raw).copy_from_slice(plaintext.as_slice());
    Ok(VaultMasterKey::from_bytes(*raw))
}

/// Wraps a VMK into a recovery-key-protected `KeyEnvelopeV2` using HKDF-SHA256 + XChaCha20-Poly1305.
pub fn wrap_vmk_with_recovery_key(
    vmk: &VaultMasterKey,
    vault_id: &str,
    recovery_key: &str,
    now_ms: u64,
) -> Result<KeyEnvelopeV2, CryptoError> {
    ensure_non_empty_id(vault_id, "vault_id")?;
    let ikm = parse_recovery_key(recovery_key)?;

    let mut salt = [0u8; SALT_BYTES];
    fill_random(&mut salt)?;
    let mut kek = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(&salt), &*ikm)
        .expand(HKDF_INFO_RECOVERY_KEK, &mut *kek)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "HKDF expand failed"))?;

    let mut nonce_bytes = [0u8; XNONCE_BYTES];
    fill_random(&mut nonce_bytes)?;

    let aad = build_recovery_key_aad(vault_id, &salt);
    let cipher = XChaCha20Poly1305::new_from_slice(&*kek)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid KEK length"))?;
    let wrapped = cipher
        .encrypt(
            XNonce::from_slice(&nonce_bytes),
            Payload {
                msg: vmk.as_bytes(),
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Failed to wrap VMK"))?;

    Ok(KeyEnvelopeV2 {
        schema_version: SYNC_SCHEMA_VERSION_V2,
        vault_id: vault_id.to_string(),
        slot: KEY_SLOT_RECOVERY.to_string(),
        kdf: KDF_HKDF_SHA256.to_string(),
        argon2: None,
        salt_b64: b64url_encode(&salt),
        nonce_b64: b64url_encode(&nonce_bytes),
        wrapped_vmk_b64: b64url_encode(&wrapped),
        updated_at_ms: now_ms,
    })
}

/// Unwraps a VMK from a recovery key `KeyEnvelopeV2`, verifying envelope metadata and AEAD tag.
pub fn unwrap_vmk_with_recovery_key(
    envelope: &KeyEnvelopeV2,
    expected_vault_id: &str,
    recovery_key: &str,
) -> Result<VaultMasterKey, CryptoError> {
    ensure_non_empty_id(expected_vault_id, "expected_vault_id")?;
    if envelope.schema_version < SYNC_SCHEMA_VERSION_V2 {
        return Err(CryptoError::new(
            CryptoErrorKind::DowngradeDetected,
            format!(
                "Key envelope schema version {} is lower than v{}",
                envelope.schema_version, SYNC_SCHEMA_VERSION_V2
            ),
        ));
    }
    if envelope.schema_version != SYNC_SCHEMA_VERSION_V2 {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidParams,
            format!(
                "Unsupported key envelope schema version {}",
                envelope.schema_version
            ),
        ));
    }
    if envelope.slot != KEY_SLOT_RECOVERY || envelope.kdf != KDF_HKDF_SHA256 {
        return Err(CryptoError::new(
            CryptoErrorKind::InvalidParams,
            "Key envelope is not an HKDF-SHA256 recovery slot",
        ));
    }
    if envelope.vault_id != expected_vault_id {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Key envelope vault_id mismatch",
        ));
    }

    let ikm = parse_recovery_key(recovery_key)?;
    let salt = b64url_decode(&envelope.salt_b64)?;
    if salt.len() != SALT_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid salt length in recovery envelope",
        ));
    }
    let nonce = b64url_decode(&envelope.nonce_b64)?;
    if nonce.len() != XNONCE_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid nonce length in recovery envelope",
        ));
    }
    let wrapped = b64url_decode(&envelope.wrapped_vmk_b64)?;
    if wrapped.len() != 32 + AEAD_TAG_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid wrapped VMK length in recovery envelope",
        ));
    }

    let mut kek = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(&salt), &*ikm)
        .expand(HKDF_INFO_RECOVERY_KEK, &mut *kek)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "HKDF expand failed"))?;

    let aad = build_recovery_key_aad(expected_vault_id, &salt);
    let cipher = XChaCha20Poly1305::new_from_slice(&*kek)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid KEK length"))?;
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &wrapped,
                    aad: &aad,
                },
            )
            .map_err(|_| {
                CryptoError::new(
                    CryptoErrorKind::AuthFailed,
                    "Recovery key authentication failed",
                )
            })?,
    );

    if plaintext.len() != 32 {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Unwrapped VMK has invalid length",
        ));
    }

    let mut raw = Zeroizing::new([0u8; 32]);
    (*raw).copy_from_slice(plaintext.as_slice());
    Ok(VaultMasterKey::from_bytes(*raw))
}

/// Computes an unpadded base64url HMAC-SHA256 over the canonical vault header fields.
pub fn compute_vault_header_mac(
    keys: &VaultCryptoKeys,
    vault_id: &str,
    schema_version: u32,
    cipher_suite: &str,
) -> String {
    let msg = build_vault_header_mac_input(vault_id, schema_version, cipher_suite);
    let mac = hmac_sha256(&keys.k_vault_mac, &msg);
    b64url_encode(&mac)
}

/// Verifies a vault header MAC in constant time, returning `TamperDetected` on mismatch.
pub fn verify_vault_header_mac(
    keys: &VaultCryptoKeys,
    vault_id: &str,
    schema_version: u32,
    cipher_suite: &str,
    expected_mac_b64: &str,
) -> Result<(), CryptoError> {
    let expected = b64url_decode(expected_mac_b64)?;
    if expected.len() != 32 {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid vault header MAC length",
        ));
    }
    let msg = build_vault_header_mac_input(vault_id, schema_version, cipher_suite);
    let actual = hmac_sha256(&keys.k_vault_mac, &msg);
    if !ct_eq(&actual, &expected) {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Vault header MAC verification failed",
        ));
    }
    Ok(())
}

/// Encrypts a vault display name with `k_manifest` + XChaCha20-Poly1305.
/// Output format: unpadded `base64url(24B nonce || ciphertext)`.
pub fn encrypt_vault_name(
    keys: &VaultCryptoKeys,
    vault_id: &str,
    vault_name: &str,
) -> Result<String, CryptoError> {
    ensure_non_empty_id(vault_id, "vault_id")?;
    let mut nonce_bytes = [0u8; XNONCE_BYTES];
    fill_random(&mut nonce_bytes)?;

    let aad = build_vault_name_aad(vault_id);
    let cipher = XChaCha20Poly1305::new_from_slice(&keys.k_manifest)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid manifest key"))?;
    let ct = cipher
        .encrypt(
            XNonce::from_slice(&nonce_bytes),
            Payload {
                msg: vault_name.as_bytes(),
                aad: &aad,
            },
        )
        .map_err(|_| {
            CryptoError::new(
                CryptoErrorKind::InvalidParams,
                "Failed to encrypt vault name",
            )
        })?;

    let mut combined = Vec::with_capacity(XNONCE_BYTES + ct.len());
    combined.extend_from_slice(&nonce_bytes);
    combined.extend_from_slice(&ct);
    Ok(b64url_encode(&combined))
}

/// Decrypts a vault display name encrypted by `encrypt_vault_name`.
pub fn decrypt_vault_name(
    keys: &VaultCryptoKeys,
    vault_id: &str,
    encrypted_b64: &str,
) -> Result<String, CryptoError> {
    ensure_non_empty_id(vault_id, "vault_id")?;
    let raw = b64url_decode(encrypted_b64)?;
    if raw.len() < XNONCE_BYTES + AEAD_TAG_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Encrypted vault name is too short",
        ));
    }
    let (nonce, ct) = raw.split_at(XNONCE_BYTES);
    let aad = build_vault_name_aad(vault_id);
    let cipher = XChaCha20Poly1305::new_from_slice(&keys.k_manifest)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid manifest key"))?;
    let plaintext = cipher
        .decrypt(XNonce::from_slice(nonce), Payload { msg: ct, aad: &aad })
        .map_err(|_| {
            CryptoError::new(
                CryptoErrorKind::TamperDetected,
                "Encrypted vault name authentication failed",
            )
        })?;

    String::from_utf8(plaintext).map_err(|_| {
        CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Decrypted vault name is not valid UTF-8",
        )
    })
}

/// Derives an opaque 64-char lowercase hex blob ID as `HMAC-SHA256(k_blob_id, sha256_bytes)`.
pub fn derive_blob_id(
    keys: &VaultCryptoKeys,
    plaintext_sha256_hex: &str,
) -> Result<String, CryptoError> {
    let sha_bytes = hex_decode_exact_32(plaintext_sha256_hex)?;
    let mac = hmac_sha256(&keys.k_blob_id, &sha_bytes);
    Ok(hex_encode_lower(&mac))
}

/// Computes the exact ciphertext byte length of a BRB2 STREAM blob for a given plaintext size.
pub fn encrypted_blob_len(plaintext_len: usize) -> usize {
    let chunk_count = if plaintext_len == 0 {
        1
    } else {
        plaintext_len.div_ceil(STREAM_CHUNK_BYTES)
    };
    STREAM_HEADER_BYTES + plaintext_len + chunk_count * AEAD_TAG_BYTES
}

/// Encrypts a plaintext stream into the BRB2 64 KiB chunked AEAD format, returning total bytes written.
pub fn encrypt_blob_stream<R: Read, W: Write>(
    keys: &VaultCryptoKeys,
    vault_id: &str,
    blob_id: &str,
    mut reader: R,
    mut writer: W,
) -> Result<u64, CryptoError> {
    ensure_non_empty_id(vault_id, "vault_id")?;
    ensure_non_empty_id(blob_id, "blob_id")?;

    let mut file_nonce = [0u8; STREAM_FILE_NONCE_BYTES];
    fill_random(&mut file_nonce)?;

    let mut header = [0u8; STREAM_HEADER_BYTES];
    header[0..4].copy_from_slice(STREAM_MAGIC);
    header[4..20].copy_from_slice(&file_nonce);
    header[20..24].copy_from_slice(&(STREAM_CHUNK_BYTES as u32).to_be_bytes());

    let mut obj_key = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(&file_nonce), &keys.k_blob_enc)
        .expand(HKDF_INFO_BLOB_STREAM_KEY, &mut *obj_key)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "HKDF expand failed"))?;

    let cipher = ChaCha20Poly1305::new_from_slice(&*obj_key)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid object key"))?;
    let aad = build_blob_aad(vault_id, blob_id, &header);

    writer.write_all(&header)?;
    let mut written_bytes: u64 = STREAM_HEADER_BYTES as u64;

    // 1-byte lookahead buffer ensures exact multiples of 65_536 bytes terminate
    // on the full chunk without emitting an extra empty trailing chunk.
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES + 1];
    let mut buffered: usize = 0;
    let mut chunk_idx: u64 = 0;

    loop {
        buffered += read_up_to(&mut reader, &mut buf[buffered..])?;
        if buffered <= STREAM_CHUNK_BYTES {
            let nonce_bytes = stream_chunk_nonce(chunk_idx, true);
            let ct = cipher
                .encrypt(
                    Nonce::from_slice(&nonce_bytes),
                    Payload {
                        msg: &buf[..buffered],
                        aad: &aad,
                    },
                )
                .map_err(|_| {
                    CryptoError::new(
                        CryptoErrorKind::InvalidParams,
                        "Failed to encrypt final blob chunk",
                    )
                })?;
            writer.write_all(&ct)?;
            written_bytes = written_bytes
                .checked_add(ct.len() as u64)
                .ok_or_else(|| {
                    CryptoError::new(CryptoErrorKind::InvalidParams, "Encrypted blob length overflow")
                })?;
            break;
        } else {
            let nonce_bytes = stream_chunk_nonce(chunk_idx, false);
            let ct = cipher
                .encrypt(
                    Nonce::from_slice(&nonce_bytes),
                    Payload {
                        msg: &buf[..STREAM_CHUNK_BYTES],
                        aad: &aad,
                    },
                )
                .map_err(|_| {
                    CryptoError::new(
                        CryptoErrorKind::InvalidParams,
                        "Failed to encrypt blob chunk",
                    )
                })?;
            writer.write_all(&ct)?;
            written_bytes = written_bytes
                .checked_add(ct.len() as u64)
                .ok_or_else(|| {
                    CryptoError::new(CryptoErrorKind::InvalidParams, "Encrypted blob length overflow")
                })?;

            buf[0] = buf[STREAM_CHUNK_BYTES];
            buffered = 1;
            chunk_idx = chunk_idx.checked_add(1).ok_or_else(|| {
                CryptoError::new(CryptoErrorKind::InvalidParams, "Blob chunk index overflow")
            })?;
        }
    }

    Ok(written_bytes)
}

/// Decrypts a BRB2 64 KiB chunked AEAD blob stream, writing plaintext to `writer` and returning
/// the lowercase hex SHA-256 digest of the decrypted plaintext.
pub fn decrypt_blob_stream<R: Read, W: Write>(
    keys: &VaultCryptoKeys,
    vault_id: &str,
    blob_id: &str,
    mut reader: R,
    mut writer: W,
) -> Result<String, CryptoError> {
    ensure_non_empty_id(vault_id, "vault_id")?;
    ensure_non_empty_id(blob_id, "blob_id")?;

    let mut header = [0u8; STREAM_HEADER_BYTES];
    let header_read = read_up_to(&mut reader, &mut header)?;
    if header_read < STREAM_HEADER_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Truncated BRB2 blob header",
        ));
    }
    if &header[0..4] != STREAM_MAGIC {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid BRB2 blob magic header",
        ));
    }
    let chunk_size = u32::from_be_bytes([header[20], header[21], header[22], header[23]]) as usize;
    if chunk_size != STREAM_CHUNK_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            format!("Unsupported BRB2 chunk size: {chunk_size}"),
        ));
    }

    let file_nonce = &header[4..20];
    let mut obj_key = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(file_nonce), &keys.k_blob_enc)
        .expand(HKDF_INFO_BLOB_STREAM_KEY, &mut *obj_key)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "HKDF expand failed"))?;

    let cipher = ChaCha20Poly1305::new_from_slice(&*obj_key)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid object key"))?;
    let aad = build_blob_aad(vault_id, blob_id, &header);

    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_MAX_CIPHERTEXT_CHUNK_BYTES + 1];
    let mut buffered: usize = 0;
    let mut chunk_idx: u64 = 0;

    loop {
        buffered += read_up_to(&mut reader, &mut buf[buffered..])?;
        if buffered == 0 {
            return Err(CryptoError::new(
                CryptoErrorKind::TamperDetected,
                "Truncated BRB2 blob stream (missing chunks)",
            ));
        }

        if buffered <= STREAM_MAX_CIPHERTEXT_CHUNK_BYTES {
            if buffered < AEAD_TAG_BYTES {
                return Err(CryptoError::new(
                    CryptoErrorKind::TamperDetected,
                    "Truncated final BRB2 chunk",
                ));
            }
            if chunk_idx > 0 && buffered == AEAD_TAG_BYTES {
                return Err(CryptoError::new(
                    CryptoErrorKind::TamperDetected,
                    "Invalid empty trailing BRB2 chunk in multi-chunk blob",
                ));
            }
            let nonce_bytes = stream_chunk_nonce(chunk_idx, true);
            let plaintext = cipher
                .decrypt(
                    Nonce::from_slice(&nonce_bytes),
                    Payload {
                        msg: &buf[..buffered],
                        aad: &aad,
                    },
                )
                .map_err(|_| {
                    CryptoError::new(
                        CryptoErrorKind::TamperDetected,
                        "BRB2 final chunk authentication failed",
                    )
                })?;
            if chunk_idx > 0 && plaintext.is_empty() {
                return Err(CryptoError::new(
                    CryptoErrorKind::TamperDetected,
                    "Invalid empty trailing BRB2 chunk in multi-chunk blob",
                ));
            }
            hasher.update(&plaintext);
            writer.write_all(&plaintext)?;
            break;
        } else {
            let nonce_bytes = stream_chunk_nonce(chunk_idx, false);
            let plaintext = cipher
                .decrypt(
                    Nonce::from_slice(&nonce_bytes),
                    Payload {
                        msg: &buf[..STREAM_MAX_CIPHERTEXT_CHUNK_BYTES],
                        aad: &aad,
                    },
                )
                .map_err(|_| {
                    CryptoError::new(
                        CryptoErrorKind::TamperDetected,
                        "BRB2 chunk authentication failed",
                    )
                })?;
            hasher.update(&plaintext);
            writer.write_all(&plaintext)?;

            buf[0] = buf[STREAM_MAX_CIPHERTEXT_CHUNK_BYTES];
            buffered = 1;
            chunk_idx = chunk_idx.checked_add(1).ok_or_else(|| {
                CryptoError::new(CryptoErrorKind::TamperDetected, "Blob chunk index overflow")
            })?;
        }
    }

    Ok(hex_encode_lower(&hasher.finalize()))
}

/// Convenience wrapper encrypting an in-memory byte slice into a BRB2 blob.
pub fn encrypt_blob_bytes(
    keys: &VaultCryptoKeys,
    vault_id: &str,
    blob_id: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let mut out = Vec::with_capacity(encrypted_blob_len(plaintext.len()));
    encrypt_blob_stream(keys, vault_id, blob_id, Cursor::new(plaintext), &mut out)?;
    Ok(out)
}

/// Convenience wrapper decrypting an in-memory BRB2 blob, returning `(plaintext, sha256_hex)`.
pub fn decrypt_blob_bytes(
    keys: &VaultCryptoKeys,
    vault_id: &str,
    blob_id: &str,
    ciphertext: &[u8],
) -> Result<(Vec<u8>, String), CryptoError> {
    let cap = ciphertext
        .len()
        .saturating_sub(STREAM_HEADER_BYTES + AEAD_TAG_BYTES);
    let mut out = Vec::with_capacity(cap);
    let sha256_hex =
        decrypt_blob_stream(keys, vault_id, blob_id, Cursor::new(ciphertext), &mut out)?;
    Ok((out, sha256_hex))
}

/// Encrypts manifest JSON bytes into an `EncryptedManifestEnvelopeV2` padded to 4096-byte multiples.
pub fn encrypt_manifest_json(
    keys: &VaultCryptoKeys,
    vault_id: &str,
    device_id: &str,
    manifest_json_bytes: &[u8],
) -> Result<EncryptedManifestEnvelopeV2, CryptoError> {
    ensure_non_empty_id(vault_id, "vault_id")?;
    ensure_non_empty_id(device_id, "device_id")?;

    let json_len = u32::try_from(manifest_json_bytes.len()).map_err(|_| {
        CryptoError::new(
            CryptoErrorKind::InvalidParams,
            "Manifest JSON exceeds 4 GiB limit",
        )
    })?;
    let raw_len = 4usize
        .checked_add(manifest_json_bytes.len())
        .ok_or_else(|| CryptoError::new(CryptoErrorKind::InvalidParams, "Manifest length overflow"))?;
    let padded_len = raw_len
        .div_ceil(MANIFEST_PAD_BLOCK_BYTES)
        .checked_mul(MANIFEST_PAD_BLOCK_BYTES)
        .ok_or_else(|| {
            CryptoError::new(
                CryptoErrorKind::InvalidParams,
                "Padded manifest length overflow",
            )
        })?;

    let mut padded = vec![0u8; padded_len];
    padded[0..4].copy_from_slice(&json_len.to_be_bytes());
    padded[4..4 + manifest_json_bytes.len()].copy_from_slice(manifest_json_bytes);

    let mut nonce_bytes = [0u8; XNONCE_BYTES];
    fill_random(&mut nonce_bytes)?;

    let aad = build_manifest_aad(vault_id, device_id);
    let cipher = XChaCha20Poly1305::new_from_slice(&keys.k_manifest)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid manifest key"))?;
    let ciphertext = cipher
        .encrypt(
            XNonce::from_slice(&nonce_bytes),
            Payload {
                msg: &padded,
                aad: &aad,
            },
        )
        .map_err(|_| {
            CryptoError::new(
                CryptoErrorKind::InvalidParams,
                "Failed to encrypt manifest envelope",
            )
        })?;

    Ok(EncryptedManifestEnvelopeV2 {
        schema_version: SYNC_SCHEMA_VERSION_V2,
        encryption: S3EncryptionMode::E2ee,
        vault_id: vault_id.to_string(),
        device_id: device_id.to_string(),
        nonce_b64: b64url_encode(&nonce_bytes),
        ciphertext_b64: b64url_encode(&ciphertext),
    })
}

/// Decrypts and validates an `EncryptedManifestEnvelopeV2`, returning the original JSON bytes.
pub fn decrypt_manifest_json(
    keys: &VaultCryptoKeys,
    expected_vault_id: &str,
    expected_device_id: &str,
    envelope: &EncryptedManifestEnvelopeV2,
) -> Result<Vec<u8>, CryptoError> {
    ensure_non_empty_id(expected_vault_id, "expected_vault_id")?;
    ensure_non_empty_id(expected_device_id, "expected_device_id")?;

    if envelope.schema_version < SYNC_SCHEMA_VERSION_V2 {
        return Err(CryptoError::new(
            CryptoErrorKind::DowngradeDetected,
            format!(
                "Manifest schema version {} is lower than v{}",
                envelope.schema_version, SYNC_SCHEMA_VERSION_V2
            ),
        ));
    }
    if envelope.schema_version != SYNC_SCHEMA_VERSION_V2 {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            format!(
                "Unsupported manifest schema version {}",
                envelope.schema_version
            ),
        ));
    }
    if envelope.encryption != S3EncryptionMode::E2ee {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Manifest envelope encryption mode is not e2ee",
        ));
    }
    if envelope.vault_id != expected_vault_id {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Manifest envelope vault_id mismatch",
        ));
    }
    if envelope.device_id != expected_device_id {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Manifest envelope device_id mismatch",
        ));
    }

    let nonce = b64url_decode(&envelope.nonce_b64)?;
    if nonce.len() != XNONCE_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid manifest nonce length",
        ));
    }
    let ciphertext = b64url_decode(&envelope.ciphertext_b64)?;
    if ciphertext.len() < MANIFEST_PAD_BLOCK_BYTES + AEAD_TAG_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Manifest ciphertext shorter than minimum padded block",
        ));
    }

    let aad = build_manifest_aad(expected_vault_id, expected_device_id);
    let cipher = XChaCha20Poly1305::new_from_slice(&keys.k_manifest)
        .map_err(|_| CryptoError::new(CryptoErrorKind::InvalidParams, "Invalid manifest key"))?;
    let padded = cipher
        .decrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| {
            CryptoError::new(
                CryptoErrorKind::TamperDetected,
                "Manifest envelope authentication failed",
            )
        })?;

    if padded.len() < MANIFEST_PAD_BLOCK_BYTES || padded.len() % MANIFEST_PAD_BLOCK_BYTES != 0 {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Decrypted manifest padding length is not a valid 4096-byte multiple",
        ));
    }

    let json_len = u32::from_be_bytes([padded[0], padded[1], padded[2], padded[3]]) as usize;
    let end = 4usize.checked_add(json_len).ok_or_else(|| {
        CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Manifest length header overflow",
        )
    })?;
    if end > padded.len() {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Manifest length header exceeds padded buffer",
        ));
    }
    let expected_padded_len = end.div_ceil(MANIFEST_PAD_BLOCK_BYTES) * MANIFEST_PAD_BLOCK_BYTES;
    if padded.len() != expected_padded_len {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Non-minimal manifest padding length",
        ));
    }
    if !padded[end..].iter().all(|&b| b == 0) {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Non-zero bytes detected in manifest padding",
        ));
    }

    Ok(padded[4..end].to_vec())
}

/// Wraps a VMK for local device storage using XChaCha20-Poly1305.
/// Output format: unpadded `base64url(24B nonce || 48B ciphertext)`.
pub fn wrap_local_device_vmk(
    device_wrapping_key: &[u8; 32],
    device_id: &str,
    vault_id: &str,
    vmk: &VaultMasterKey,
) -> Result<String, CryptoError> {
    ensure_non_empty_id(device_id, "device_id")?;
    ensure_non_empty_id(vault_id, "vault_id")?;

    let mut nonce_bytes = [0u8; XNONCE_BYTES];
    fill_random(&mut nonce_bytes)?;

    let aad = build_local_vmk_aad(device_id, vault_id);
    let cipher = XChaCha20Poly1305::new_from_slice(device_wrapping_key).map_err(|_| {
        CryptoError::new(
            CryptoErrorKind::InvalidParams,
            "Invalid device wrapping key",
        )
    })?;
    let ct = cipher
        .encrypt(
            XNonce::from_slice(&nonce_bytes),
            Payload {
                msg: vmk.as_bytes(),
                aad: &aad,
            },
        )
        .map_err(|_| {
            CryptoError::new(
                CryptoErrorKind::InvalidParams,
                "Failed to wrap local device VMK",
            )
        })?;

    let mut combined = Vec::with_capacity(XNONCE_BYTES + ct.len());
    combined.extend_from_slice(&nonce_bytes);
    combined.extend_from_slice(&ct);
    Ok(b64url_encode(&combined))
}

/// Unwraps a locally stored device VMK encrypted by `wrap_local_device_vmk`.
pub fn unwrap_local_device_vmk(
    device_wrapping_key: &[u8; 32],
    device_id: &str,
    vault_id: &str,
    wrapped_b64: &str,
) -> Result<VaultMasterKey, CryptoError> {
    ensure_non_empty_id(device_id, "device_id")?;
    ensure_non_empty_id(vault_id, "vault_id")?;

    let raw = b64url_decode(wrapped_b64)?;
    if raw.len() != XNONCE_BYTES + 32 + AEAD_TAG_BYTES {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Invalid wrapped local VMK payload length",
        ));
    }
    let (nonce, ct) = raw.split_at(XNONCE_BYTES);
    let aad = build_local_vmk_aad(device_id, vault_id);
    let cipher = XChaCha20Poly1305::new_from_slice(device_wrapping_key).map_err(|_| {
        CryptoError::new(
            CryptoErrorKind::InvalidParams,
            "Invalid device wrapping key",
        )
    })?;
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(XNonce::from_slice(nonce), Payload { msg: ct, aad: &aad })
            .map_err(|_| {
                CryptoError::new(
                    CryptoErrorKind::AuthFailed,
                    "Local device VMK authentication failed",
                )
            })?,
    );

    if plaintext.len() != 32 {
        return Err(CryptoError::new(
            CryptoErrorKind::TamperDetected,
            "Unwrapped local VMK has invalid length",
        ));
    }

    let mut out = Zeroizing::new([0u8; 32]);
    (*out).copy_from_slice(plaintext.as_slice());
    Ok(VaultMasterKey::from_bytes(*out))
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    struct PartialReader<'a> {
        data: &'a [u8],
        pos: usize,
        step: usize,
    }

    impl<'a> PartialReader<'a> {
        fn new(data: &'a [u8], step: usize) -> Self {
            Self { data, pos: 0, step }
        }
    }

    impl Read for PartialReader<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            let remaining = self.data.len() - self.pos;
            let to_copy = remaining.min(buf.len()).min(self.step);
            buf[..to_copy].copy_from_slice(&self.data[self.pos..self.pos + to_copy]);
            self.pos += to_copy;
            Ok(to_copy)
        }
    }

    fn sha256_hex_local(data: &[u8]) -> String {
        hex_encode_lower(&Sha256::digest(data))
    }

    #[test]
    fn internal_codecs_and_hmac_match_rfc_vectors() {
        // RFC 4231 Test Case 1 & 2
        let mac1 = hmac_sha256(&[0x0bu8; 20], b"Hi There");
        assert_eq!(
            hex_encode_lower(&mac1),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
        let mac2 = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex_encode_lower(&mac2),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // Cross-check HMAC-SHA256 against HKDF-Extract with a >64-byte key
        let long_key = [0xabu8; 80];
        let (prk, _) = Hkdf::<Sha256>::extract(Some(&long_key), b"long-key-msg");
        assert_eq!(&hmac_sha256(&long_key, b"long-key-msg")[..], prk.as_slice());

        // RFC 4648 Base64URL unpadded vectors
        for (raw, expected) in [
            (&b""[..], ""),
            (&b"f"[..], "Zg"),
            (&b"fo"[..], "Zm8"),
            (&b"foo"[..], "Zm9v"),
            (&b"foob"[..], "Zm9vYg"),
            (&b"fooba"[..], "Zm9vYmE"),
            (&b"foobar"[..], "Zm9vYmFy"),
            (&[0xfb, 0xff, 0xfe], "-__-"),
        ] {
            assert_eq!(b64url_encode(raw), expected);
            assert_eq!(b64url_decode(expected).unwrap(), raw);
        }
        // Reject padded and non-canonical base64url
        assert!(b64url_decode("Zg==").is_err());
        assert!(b64url_decode("Zh").is_err());
        assert!(b64url_decode("A").is_err());

        // RFC 4648 Base32 unpadded vectors
        for (raw, expected) in [
            (&b""[..], ""),
            (&b"f"[..], "MY"),
            (&b"fo"[..], "MZXQ"),
            (&b"foo"[..], "MZXW6"),
            (&b"foob"[..], "MZXW6YQ"),
            (&b"fooba"[..], "MZXW6YTB"),
            (&b"foobar"[..], "MZXW6YTBOI"),
        ] {
            assert_eq!(base32_encode_upper_unpadded(raw), expected);
            assert_eq!(base32_decode_unpadded(expected).unwrap(), raw);
        }

        assert!(ct_eq(b"same-bytes", b"same-bytes"));
        assert!(!ct_eq(b"same-bytes", b"same-byteX"));
        assert!(!ct_eq(b"short", b"longer"));
    }

    #[test]
    fn serde_enums_and_dtos_match_wire_contract() {
        assert_eq!(
            serde_json::to_string(&S3EncryptionMode::Standard).unwrap(),
            "\"standard\""
        );
        assert_eq!(
            serde_json::to_string(&S3EncryptionMode::E2ee).unwrap(),
            "\"e2ee\""
        );
        assert_eq!(
            serde_json::to_string(&S3RemoteEncryptionState::None).unwrap(),
            "\"none\""
        );
        assert_eq!(
            serde_json::to_string(&S3RemoteEncryptionState::StandardV1).unwrap(),
            "\"standard-v1\""
        );
        assert_eq!(
            serde_json::to_string(&S3RemoteEncryptionState::E2eeV2).unwrap(),
            "\"e2ee-v2\""
        );

        let default_argon2 = Argon2ParamsDto::default();
        assert_eq!(default_argon2.m_cost_kib, 65_536);
        assert_eq!(default_argon2.t_cost, 3);
        assert_eq!(default_argon2.p_cost, 4);

        let json = serde_json::to_string(&default_argon2).unwrap();
        assert!(json.contains("\"mCostKib\":65536"));
        assert!(json.contains("\"tCost\":3"));
        assert!(json.contains("\"pCost\":4"));
    }

    #[test]
    fn passphrase_validation_rules() {
        assert_eq!(
            validate_new_passphrase("").unwrap_err().kind,
            CryptoErrorKind::PassphraseTooShort
        );
        assert_eq!(
            validate_new_passphrase("        ").unwrap_err().kind,
            CryptoErrorKind::PassphraseTooShort
        );
        assert_eq!(
            validate_new_passphrase("1234567").unwrap_err().kind,
            CryptoErrorKind::PassphraseTooShort
        );
        assert!(validate_new_passphrase("12345678").is_ok());
        assert!(validate_new_passphrase("密码测试一二三四").is_ok());
        assert_eq!(
            validate_new_passphrase("密码测试一二三").unwrap_err().kind,
            CryptoErrorKind::PassphraseTooShort
        );
    }

    #[test]
    fn recovery_key_generation_and_strict_parsing() {
        let (formatted, raw) = generate_recovery_key().unwrap();
        assert!(formatted.starts_with(RECOVERY_KEY_PREFIX));
        let groups: Vec<&str> = formatted
            .strip_prefix(RECOVERY_KEY_PREFIX)
            .unwrap()
            .split('-')
            .collect();
        assert_eq!(groups.len(), 13);
        assert!(groups.iter().all(|g| g.len() == 4));

        // Exact parse, lowercase parse, hyphenless + surrounding whitespace parse
        assert_eq!(*parse_recovery_key(&formatted).unwrap(), *raw);
        let lower_ws = format!("  {}  ", formatted.to_ascii_lowercase());
        assert_eq!(*parse_recovery_key(&lower_ws).unwrap(), *raw);
        let no_hyphens = formatted.replace('-', "");
        assert_eq!(*parse_recovery_key(&no_hyphens).unwrap(), *raw);

        // Wrong prefix
        let wrong_prefix = formatted.replacen("BRK2-", "BRK1-", 1);
        assert_eq!(
            parse_recovery_key(&wrong_prefix).unwrap_err().kind,
            CryptoErrorKind::InvalidRecoveryKey
        );

        // Wrong length (51 or 53 chars)
        let too_short = &formatted[..formatted.len() - 1];
        assert_eq!(
            parse_recovery_key(too_short).unwrap_err().kind,
            CryptoErrorKind::InvalidRecoveryKey
        );
        let too_long = format!("{formatted}A");
        assert_eq!(
            parse_recovery_key(&too_long).unwrap_err().kind,
            CryptoErrorKind::InvalidRecoveryKey
        );

        // Non-zero trailing 4 bits: last Base32 char of 52-char encoding of 32 bytes can only be 'A' (0) or 'Q' (16)
        let mut bad_tail = formatted.clone();
        bad_tail.pop();
        bad_tail.push('B'); // value 1 -> lower 4 bits = 0001 != 0
        assert_eq!(
            parse_recovery_key(&bad_tail).unwrap_err().kind,
            CryptoErrorKind::InvalidRecoveryKey
        );
    }

    #[test]
    fn dual_key_envelopes_wrap_unwrap_and_reject_errors() {
        let vmk = VaultMasterKey::generate().unwrap();
        let vault_id = "vault-01JABC";
        let passphrase = "correct-horse-battery-staple";
        let params = fast_test_argon2_params();
        let (recovery_key, _) = generate_recovery_key().unwrap();

        let pass_env =
            wrap_vmk_with_passphrase(&vmk, vault_id, passphrase, params, 1_700_000_000_000)
                .unwrap();
        assert_eq!(pass_env.schema_version, SYNC_SCHEMA_VERSION_V2);
        assert_eq!(pass_env.slot, "passphrase");
        assert_eq!(pass_env.kdf, "argon2id");
        assert_eq!(pass_env.argon2, Some(params));

        let rec_env =
            wrap_vmk_with_recovery_key(&vmk, vault_id, &recovery_key, 1_700_000_000_001).unwrap();
        assert_eq!(rec_env.schema_version, SYNC_SCHEMA_VERSION_V2);
        assert_eq!(rec_env.slot, "recovery");
        assert_eq!(rec_env.kdf, "hkdf-sha256");
        assert_eq!(rec_env.argon2, None);
        // Recovery envelope omits `argon2` field when serialized
        let rec_json = serde_json::to_string(&rec_env).unwrap();
        assert!(!rec_json.contains("argon2"));

        // Both envelopes recover the exact same VMK
        let vmk_from_pass = unwrap_vmk_with_passphrase(&pass_env, vault_id, passphrase).unwrap();
        let vmk_from_rec = unwrap_vmk_with_recovery_key(&rec_env, vault_id, &recovery_key).unwrap();
        assert_eq!(vmk_from_pass.as_bytes(), vmk.as_bytes());
        assert_eq!(vmk_from_rec.as_bytes(), vmk.as_bytes());

        // Wrong passphrase -> AuthFailed
        assert_eq!(
            unwrap_vmk_with_passphrase(&pass_env, vault_id, "wrong-passphrase-123")
                .unwrap_err()
                .kind,
            CryptoErrorKind::AuthFailed
        );

        // Wrong recovery key (valid format, different bytes) -> AuthFailed
        let (other_recovery_key, _) = generate_recovery_key().unwrap();
        assert_eq!(
            unwrap_vmk_with_recovery_key(&rec_env, vault_id, &other_recovery_key)
                .unwrap_err()
                .kind,
            CryptoErrorKind::AuthFailed
        );

        // Malformed recovery key -> InvalidRecoveryKey
        assert_eq!(
            unwrap_vmk_with_recovery_key(&rec_env, vault_id, "BRK2-INVALID")
                .unwrap_err()
                .kind,
            CryptoErrorKind::InvalidRecoveryKey
        );

        // Cross-vault envelope substitution -> TamperDetected
        assert_eq!(
            unwrap_vmk_with_passphrase(&pass_env, "vault-other", passphrase)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );
        assert_eq!(
            unwrap_vmk_with_recovery_key(&rec_env, "vault-other", &recovery_key)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );

        // Tampering Argon2 params inside envelope (still in bounds) breaks AAD -> AuthFailed
        let mut weakened = pass_env.clone();
        weakened.argon2 = Some(Argon2ParamsDto {
            m_cost_kib: 8_192,
            t_cost: 1,
            p_cost: 1,
        });
        assert_eq!(
            unwrap_vmk_with_passphrase(&weakened, vault_id, passphrase)
                .unwrap_err()
                .kind,
            CryptoErrorKind::AuthFailed
        );

        // Schema downgrade -> DowngradeDetected
        let mut downgraded = pass_env.clone();
        downgraded.schema_version = 1;
        assert_eq!(
            unwrap_vmk_with_passphrase(&downgraded, vault_id, passphrase)
                .unwrap_err()
                .kind,
            CryptoErrorKind::DowngradeDetected
        );
    }

    #[test]
    fn argon2_out_of_bounds_params_are_rejected() {
        let vmk = VaultMasterKey::generate().unwrap();
        let vault_id = "vault-bounds";
        let passphrase = "valid-passphrase-123";
        let valid_env = wrap_vmk_with_passphrase(
            &vmk,
            vault_id,
            passphrase,
            fast_test_argon2_params(),
            100,
        )
        .unwrap();

        let bad_cases = [
            Argon2ParamsDto { m_cost_kib: 4_095, t_cost: 1, p_cost: 1 },
            Argon2ParamsDto { m_cost_kib: 262_145, t_cost: 1, p_cost: 1 },
            Argon2ParamsDto { m_cost_kib: 4_096, t_cost: 0, p_cost: 1 },
            Argon2ParamsDto { m_cost_kib: 4_096, t_cost: 11, p_cost: 1 },
            Argon2ParamsDto { m_cost_kib: 4_096, t_cost: 1, p_cost: 0 },
            Argon2ParamsDto { m_cost_kib: 4_096, t_cost: 1, p_cost: 9 },
        ];

        for bad in bad_cases {
            assert_eq!(
                wrap_vmk_with_passphrase(&vmk, vault_id, passphrase, bad, 100)
                    .unwrap_err()
                    .kind,
                CryptoErrorKind::InvalidParams
            );

            let mut poisoned = valid_env.clone();
            poisoned.argon2 = Some(bad);
            assert_eq!(
                unwrap_vmk_with_passphrase(&poisoned, vault_id, passphrase)
                    .unwrap_err()
                    .kind,
                CryptoErrorKind::InvalidParams
            );
        }
    }

    #[test]
    fn derive_keys_header_mac_vault_name_and_blob_id() {
        let vmk = VaultMasterKey::from_bytes([0x42u8; 32]);
        assert_eq!(
            derive_vault_keys(&vmk, "   ").unwrap_err().kind,
            CryptoErrorKind::InvalidParams
        );

        let keys_a = derive_vault_keys(&vmk, "vault-a").unwrap();
        let keys_b = derive_vault_keys(&vmk, "vault-b").unwrap();

        // Subkeys within same vault are distinct, and different vaults derive distinct keys
        assert_ne!(keys_a.k_blob_id, keys_a.k_blob_enc);
        assert_ne!(keys_a.k_blob_enc, keys_a.k_manifest);
        assert_ne!(keys_a.k_manifest, keys_a.k_vault_mac);
        assert_ne!(keys_a.k_blob_enc, keys_b.k_blob_enc);

        // Vault header MAC
        let mac = compute_vault_header_mac(
            &keys_a,
            "vault-a",
            SYNC_SCHEMA_VERSION_V2,
            CIPHER_SUITE_V2,
        );
        verify_vault_header_mac(
            &keys_a,
            "vault-a",
            SYNC_SCHEMA_VERSION_V2,
            CIPHER_SUITE_V2,
            &mac,
        )
        .unwrap();
        assert_eq!(
            verify_vault_header_mac(&keys_a, "vault-a", 1, CIPHER_SUITE_V2, &mac)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );
        assert_eq!(
            verify_vault_header_mac(
                &keys_b,
                "vault-a",
                SYNC_SCHEMA_VERSION_V2,
                CIPHER_SUITE_V2,
                &mac
            )
            .unwrap_err()
            .kind,
            CryptoErrorKind::TamperDetected
        );

        // Vault name encryption & cross-vault tamper rejection
        let enc_name = encrypt_vault_name(&keys_a, "vault-a", "我的知识库 / Notes").unwrap();
        assert_eq!(
            decrypt_vault_name(&keys_a, "vault-a", &enc_name).unwrap(),
            "我的知识库 / Notes"
        );
        assert_eq!(
            decrypt_vault_name(&keys_a, "vault-b", &enc_name)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );

        // Opaque blob ID derivation
        let pt_sha = sha256_hex_local(b"hello beread");
        let blob_id_1 = derive_blob_id(&keys_a, &pt_sha).unwrap();
        let blob_id_2 = derive_blob_id(&keys_a, &pt_sha.to_ascii_uppercase()).unwrap();
        assert_eq!(blob_id_1.len(), 64);
        assert_eq!(blob_id_1, blob_id_2);
        assert_ne!(blob_id_1, pt_sha);
        assert_ne!(blob_id_1, derive_blob_id(&keys_b, &pt_sha).unwrap());
        assert_eq!(
            derive_blob_id(&keys_a, "not-a-valid-sha256").unwrap_err().kind,
            CryptoErrorKind::InvalidParams
        );
    }

    #[test]
    fn blob_stream_chunk_boundaries_and_partial_reads() {
        let vmk = VaultMasterKey::generate().unwrap();
        let vault_id = "vault-stream";
        let keys = derive_vault_keys(&vmk, vault_id).unwrap();

        let sizes = [
            0usize,
            1,
            65_535,
            65_536,
            65_537,
            131_072,
            200 * 1024,
        ];

        for size in sizes {
            let plaintext: Vec<u8> = (0..size).map(|i| ((i * 31 + 7) & 0xff) as u8).collect();
            let expected_sha = sha256_hex_local(&plaintext);
            let blob_id = derive_blob_id(&keys, &expected_sha).unwrap();

            // Test bytes helpers
            let ciphertext = encrypt_blob_bytes(&keys, vault_id, &blob_id, &plaintext).unwrap();
            assert_eq!(ciphertext.len(), encrypted_blob_len(size));
            assert_eq!(&ciphertext[0..4], STREAM_MAGIC);

            let (decrypted, actual_sha) =
                decrypt_blob_bytes(&keys, vault_id, &blob_id, &ciphertext).unwrap();
            assert_eq!(decrypted, plaintext);
            assert_eq!(actual_sha, expected_sha);

            // Test streaming with awkward partial reads (137-byte read increments)
            let mut stream_ct = Vec::new();
            let written = encrypt_blob_stream(
                &keys,
                vault_id,
                &blob_id,
                PartialReader::new(&plaintext, 137),
                &mut stream_ct,
            )
            .unwrap();
            assert_eq!(written as usize, encrypted_blob_len(size));
            assert_eq!(stream_ct.len(), encrypted_blob_len(size));

            let mut stream_pt = Vec::new();
            let stream_sha = decrypt_blob_stream(
                &keys,
                vault_id,
                &blob_id,
                PartialReader::new(&stream_ct, 251),
                &mut stream_pt,
            )
            .unwrap();
            assert_eq!(stream_pt, plaintext);
            assert_eq!(stream_sha, expected_sha);
        }

        // Verify exact 65_536B plaintext has NO extra trailing 0B chunk (only 1 AEAD tag)
        assert_eq!(encrypted_blob_len(65_536), 24 + 65_536 + 16);
        assert_eq!(encrypted_blob_len(0), 24 + 16);
        assert_eq!(encrypted_blob_len(65_537), 24 + 65_537 + 32);
    }

    #[test]
    fn blob_stream_rejects_bit_flip_truncation_substitution_and_empty_tail() {
        let vmk = VaultMasterKey::generate().unwrap();
        let vault_id = "vault-tamper";
        let keys = derive_vault_keys(&vmk, vault_id).unwrap();

        let plaintext = vec![0x5au8; 200 * 1024];
        let pt_sha = sha256_hex_local(&plaintext);
        let blob_id = derive_blob_id(&keys, &pt_sha).unwrap();
        let ciphertext = encrypt_blob_bytes(&keys, vault_id, &blob_id, &plaintext).unwrap();

        // 1. Single-bit flips across header, first chunk, and final chunk
        for &offset in &[0usize, 10, 23, 24, 1000, ciphertext.len() - 1] {
            let mut mutated = ciphertext.clone();
            mutated[offset] ^= 0x01;
            assert_eq!(
                decrypt_blob_bytes(&keys, vault_id, &blob_id, &mutated)
                    .unwrap_err()
                    .kind,
                CryptoErrorKind::TamperDetected
            );
        }

        // 2. Truncate after header only
        assert_eq!(
            decrypt_blob_bytes(&keys, vault_id, &blob_id, &ciphertext[..STREAM_HEADER_BYTES])
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );

        // 3. Truncate after full first chunk (attacker removes remaining chunks; final-flag mismatch)
        let after_first_chunk = STREAM_HEADER_BYTES + STREAM_MAX_CIPHERTEXT_CHUNK_BYTES;
        assert_eq!(
            decrypt_blob_bytes(&keys, vault_id, &blob_id, &ciphertext[..after_first_chunk])
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );

        // 4. Truncate last 1 byte
        assert_eq!(
            decrypt_blob_bytes(
                &keys,
                vault_id,
                &blob_id,
                &ciphertext[..ciphertext.len() - 1]
            )
            .unwrap_err()
            .kind,
            CryptoErrorKind::TamperDetected
        );

        // 5. Cross-blob_id substitution
        let other_blob_id = derive_blob_id(&keys, &sha256_hex_local(b"different")).unwrap();
        assert_eq!(
            decrypt_blob_bytes(&keys, vault_id, &other_blob_id, &ciphertext)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );

        // 6. Cross-vault substitution
        assert_eq!(
            decrypt_blob_bytes(&keys, "vault-other", &blob_id, &ciphertext)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );

        // 7. Reject forged 2-chunk stream whose final chunk has 0B plaintext (even if validly keyed)
        let mut file_nonce = [0x11u8; STREAM_FILE_NONCE_BYTES];
        file_nonce[0] = 0x22;
        let mut header = [0u8; STREAM_HEADER_BYTES];
        header[0..4].copy_from_slice(STREAM_MAGIC);
        header[4..20].copy_from_slice(&file_nonce);
        header[20..24].copy_from_slice(&(STREAM_CHUNK_BYTES as u32).to_be_bytes());
        let mut obj_key = Zeroizing::new([0u8; 32]);
        Hkdf::<Sha256>::new(Some(&file_nonce), &keys.k_blob_enc)
            .expand(HKDF_INFO_BLOB_STREAM_KEY, &mut *obj_key)
            .unwrap();
        let cipher = ChaCha20Poly1305::new_from_slice(&*obj_key).unwrap();
        let aad = build_blob_aad(vault_id, &blob_id, &header);

        let chunk0 = cipher
            .encrypt(
                Nonce::from_slice(&stream_chunk_nonce(0, false)),
                Payload {
                    msg: &vec![0x77u8; STREAM_CHUNK_BYTES],
                    aad: &aad,
                },
            )
            .unwrap();
        let empty_tail = cipher
            .encrypt(
                Nonce::from_slice(&stream_chunk_nonce(1, true)),
                Payload {
                    msg: &[],
                    aad: &aad,
                },
            )
            .unwrap();
        let mut malformed = Vec::new();
        malformed.extend_from_slice(&header);
        malformed.extend_from_slice(&chunk0);
        malformed.extend_from_slice(&empty_tail);
        assert_eq!(
            decrypt_blob_bytes(&keys, vault_id, &blob_id, &malformed)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );
    }

    #[test]
    fn manifest_4096_padding_boundaries_and_tamper_rejection() {
        let vmk = VaultMasterKey::generate().unwrap();
        let vault_id = "vault-manifest";
        let device_id = "dev-mac-01";
        let keys = derive_vault_keys(&vmk, vault_id).unwrap();

        let cases = [
            (0usize, 4_096usize),
            (1, 4_096),
            (4_091, 4_096),
            (4_092, 4_096),
            (4_093, 8_192),
            (8_188, 8_192),
            (8_189, 12_288),
        ];

        for (json_len, expected_padded) in cases {
            let payload = vec![b'x'; json_len];
            let env = encrypt_manifest_json(&keys, vault_id, device_id, &payload).unwrap();
            assert_eq!(env.schema_version, SYNC_SCHEMA_VERSION_V2);
            assert_eq!(env.encryption, S3EncryptionMode::E2ee);
            let ct = b64url_decode(&env.ciphertext_b64).unwrap();
            assert_eq!(ct.len(), expected_padded + AEAD_TAG_BYTES);

            let decrypted = decrypt_manifest_json(&keys, vault_id, device_id, &env).unwrap();
            assert_eq!(decrypted, payload);
        }

        let env = encrypt_manifest_json(&keys, vault_id, device_id, br#"{"files":{}}"#).unwrap();

        // Cross-device manifest substitution -> TamperDetected
        assert_eq!(
            decrypt_manifest_json(&keys, vault_id, "dev-mac-02", &env)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );

        // Even if attacker rewrites outer device_id field, AAD catches substitution
        let mut spoofed_device = env.clone();
        spoofed_device.device_id = "dev-mac-02".to_string();
        assert_eq!(
            decrypt_manifest_json(&keys, vault_id, "dev-mac-02", &spoofed_device)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );

        // Downgrade schema_version < 2 -> DowngradeDetected
        let mut downgraded = env.clone();
        downgraded.schema_version = 1;
        assert_eq!(
            decrypt_manifest_json(&keys, vault_id, device_id, &downgraded)
                .unwrap_err()
                .kind,
            CryptoErrorKind::DowngradeDetected
        );

        // Non-e2ee encryption mode on v2 -> TamperDetected
        let mut wrong_mode = env.clone();
        wrong_mode.encryption = S3EncryptionMode::Standard;
        assert_eq!(
            decrypt_manifest_json(&keys, vault_id, device_id, &wrong_mode)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );

        // Single-bit flip in manifest ciphertext -> TamperDetected
        let mut raw_ct = b64url_decode(&env.ciphertext_b64).unwrap();
        raw_ct[17] ^= 0x80;
        let mut tampered = env.clone();
        tampered.ciphertext_b64 = b64url_encode(&raw_ct);
        assert_eq!(
            decrypt_manifest_json(&keys, vault_id, device_id, &tampered)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );

        // Non-zero padding byte (validly encrypted with key) -> TamperDetected
        let mut bad_padded = vec![0u8; 4_096];
        bad_padded[0..4].copy_from_slice(&2u32.to_be_bytes());
        bad_padded[4..6].copy_from_slice(b"{}");
        bad_padded[4_095] = 0x01; // non-zero padding byte
        let nonce_bytes = [0x33u8; XNONCE_BYTES];
        let aad = build_manifest_aad(vault_id, device_id);
        let cipher = XChaCha20Poly1305::new_from_slice(&keys.k_manifest).unwrap();
        let bad_ct = cipher
            .encrypt(
                XNonce::from_slice(&nonce_bytes),
                Payload {
                    msg: &bad_padded,
                    aad: &aad,
                },
            )
            .unwrap();
        let bad_pad_env = EncryptedManifestEnvelopeV2 {
            schema_version: SYNC_SCHEMA_VERSION_V2,
            encryption: S3EncryptionMode::E2ee,
            vault_id: vault_id.to_string(),
            device_id: device_id.to_string(),
            nonce_b64: b64url_encode(&nonce_bytes),
            ciphertext_b64: b64url_encode(&bad_ct),
        };
        assert_eq!(
            decrypt_manifest_json(&keys, vault_id, device_id, &bad_pad_env)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );
    }

    #[test]
    fn local_device_vmk_wrap_and_unwrap() {
        let device_key = [0x99u8; 32];
        let other_device_key = [0x88u8; 32];
        let vmk = VaultMasterKey::generate().unwrap();

        let wrapped = wrap_local_device_vmk(&device_key, "dev-1", "vault-1", &vmk).unwrap();
        let decoded = b64url_decode(&wrapped).unwrap();
        assert_eq!(decoded.len(), XNONCE_BYTES + 32 + AEAD_TAG_BYTES);

        let unwrapped = unwrap_local_device_vmk(&device_key, "dev-1", "vault-1", &wrapped).unwrap();
        assert_eq!(unwrapped.as_bytes(), vmk.as_bytes());

        // Wrong wrapping key -> AuthFailed
        assert_eq!(
            unwrap_local_device_vmk(&other_device_key, "dev-1", "vault-1", &wrapped)
                .unwrap_err()
                .kind,
            CryptoErrorKind::AuthFailed
        );

        // Wrong device_id or vault_id -> AuthFailed (AAD mismatch)
        assert_eq!(
            unwrap_local_device_vmk(&device_key, "dev-2", "vault-1", &wrapped)
                .unwrap_err()
                .kind,
            CryptoErrorKind::AuthFailed
        );
        assert_eq!(
            unwrap_local_device_vmk(&device_key, "dev-1", "vault-2", &wrapped)
                .unwrap_err()
                .kind,
            CryptoErrorKind::AuthFailed
        );

        // Truncated payload -> TamperDetected
        let truncated = b64url_encode(&decoded[..decoded.len() - 1]);
        assert_eq!(
            unwrap_local_device_vmk(&device_key, "dev-1", "vault-1", &truncated)
                .unwrap_err()
                .kind,
            CryptoErrorKind::TamperDetected
        );
    }
}
