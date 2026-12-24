//! Cryptographically verified automatic and one-click updater for Portico Desktop.
//!
//! Every update is authenticated against Portico's pinned Ed25519 release public key
//! (`trust/release-public-key.bin`). Release metadata is discovered via the GitHub Releases API
//! for the configured channel (`stable` or `nightly`), `release-manifest.json` is verified
//! against `release-manifest.sig` before being parsed, and the platform installer asset is
//! stream-downloaded into a private cache directory while verifying its exact byte length and
//! SHA-256 digest against the signed manifest.
use ring::digest::{Context as Sha256Context, SHA256};
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::{Deserialize, Deserializer, Serialize};
use std::cmp::Ordering;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

/// Pinned 32-byte raw Ed25519 release signing public key (matches `trust/release-public-key.bin`).
pub const RELEASE_PUBLIC_KEY: [u8; 32] = [
    0x29, 0x22, 0xa6, 0xe7, 0xeb, 0xfb, 0x49, 0xfe,
    0x66, 0xea, 0x35, 0x3f, 0x54, 0xd1, 0x91, 0x11,
    0x2f, 0xc3, 0x30, 0x37, 0xf5, 0x74, 0x07, 0x0d,
    0x0c, 0xe4, 0xbd, 0x56, 0x48, 0x63, 0x4e, 0xea,
];

const STABLE_RELEASES_PATH: &str = "/repos/PorticoMediaServer/portico/releases/latest";
const NIGHTLY_RELEASES_PATH: &str = "/repos/PorticoMediaServer/portico/releases?per_page=20";
const DEFAULT_API_ORIGIN: &str = "https://api.github.com";
const TEST_ORIGIN_ENV: &str = "PORTICO_DESKTOP_UPDATES_ORIGIN";
const PREFS_FILE: &str = "updater.json";
const UPDATES_CACHE_DIR: &str = "updates";
const MANIFEST_ASSET_NAME: &str = "release-manifest.json";
const SIGNATURE_ASSET_NAME: &str = "release-manifest.sig";
#[cfg(any(target_os = "macos", test))]
const MACOS_BUNDLE_ID: &str = "tv.getportico.desktop";

const MAX_RELEASES_JSON_BYTES: u64 = 2 << 20;
const MAX_MANIFEST_BYTES: u64 = 512 << 10;
const SIGNATURE_BYTES: usize = 64;
const MAX_ASSET_BYTES: u64 = 512 << 20;
const MAX_RELEASE_NOTES_CHARS: usize = 16_000;
const MAX_REDIRECTS: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Stable,
    Nightly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdatePhase {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Verifying,
    Ready,
    Installing,
    ManualRequired,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallMode {
    Silent,
    InPlace,
    Manual,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePrefs {
    pub channel: Channel,
    pub auto_check: bool,
    pub auto_install: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dismissed_version: Option<String>,
}

impl UpdatePrefs {
    pub fn defaults_for(target: PlatformTarget) -> Self {
        Self {
            channel: Channel::Stable,
            auto_check: true,
            auto_install: matches!(target.default_install_mode(), InstallMode::Silent | InstallMode::InPlace),
            dismissed_version: None,
        }
    }
}

fn deserialize_nullable_string<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePrefsPatch {
    pub channel: Option<Channel>,
    pub auto_check: Option<bool>,
    pub auto_install: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    pub dismissed_version: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableRelease {
    pub version: String,
    pub tag: String,
    pub name: String,
    pub notes: String,
    pub release_url: String,
    pub published_at: String,
    pub prerelease: bool,
    pub asset_name: String,
    pub asset_bytes: u64,
    pub asset_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    pub current_version: String,
    pub is_dev_build: bool,
    pub platform: String,
    pub install_mode: InstallMode,
    pub prefs: UpdatePrefs,
    pub phase: UpdatePhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available: Option<AvailableRelease>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<DownloadProgress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verified_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)] // Each platform constructs only the variants applicable to its OS.
pub enum InstallOutcome {
    /// Detached installer/swapper helper launched; the app should shut down cleanly.
    Restarting,
    /// Verified package is ready for user-driven installation at the returned path.
    OpenPath(PathBuf),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // Constructed on Linux targets and in cross-platform unit tests.
pub enum LinuxPackageFormat {
    Deb,
    Rpm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // Each target OS constructs its own variant; tests cover all variants.
pub enum PlatformTarget {
    WindowsX64,
    MacOsArm64,
    LinuxX64(LinuxPackageFormat),
    Unsupported,
}

impl PlatformTarget {
    pub fn current() -> Self {
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        {
            Self::WindowsX64
        }
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        {
            Self::MacOsArm64
        }
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        {
            Self::LinuxX64(detect_linux_package_format())
        }
        #[cfg(not(any(
            all(target_os = "windows", target_arch = "x86_64"),
            all(target_os = "macos", target_arch = "aarch64"),
            all(target_os = "linux", target_arch = "x86_64"),
        )))]
        {
            Self::Unsupported
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::WindowsX64 => "windows-x64",
            Self::MacOsArm64 => "macos-arm64",
            Self::LinuxX64(LinuxPackageFormat::Deb) => "linux-x64-deb",
            Self::LinuxX64(LinuxPackageFormat::Rpm) => "linux-x64-rpm",
            Self::Unsupported => "unsupported",
        }
    }

    pub fn asset_name(self) -> Option<&'static str> {
        match self {
            Self::WindowsX64 => Some("Portico-Desktop-Windows-x64.exe"),
            Self::MacOsArm64 => Some("Portico-Desktop-macOS-arm64.dmg"),
            Self::LinuxX64(LinuxPackageFormat::Deb) => Some("portico-desktop-linux-x64.deb"),
            Self::LinuxX64(LinuxPackageFormat::Rpm) => Some("portico-desktop-linux-x64.rpm"),
            Self::Unsupported => None,
        }
    }

    pub fn default_install_mode(self) -> InstallMode {
        match self {
            Self::WindowsX64 => InstallMode::Silent,
            Self::MacOsArm64 => InstallMode::InPlace,
            Self::LinuxX64(_) | Self::Unsupported => InstallMode::Manual,
        }
    }
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn detect_linux_format_from(os_release: Option<&str>, has_dpkg: bool, has_rpm: bool) -> LinuxPackageFormat {
    if let Some(text) = os_release {
        let mut id = String::new();
        let mut id_like = String::new();
        for line in text.lines() {
            let trimmed = line.trim();
            if let Some(val) = trimmed.strip_prefix("ID=") {
                id = val.trim_matches(['"', '\'']).to_ascii_lowercase();
            } else if let Some(val) = trimmed.strip_prefix("ID_LIKE=") {
                id_like = val.trim_matches(['"', '\'']).to_ascii_lowercase();
            }
        }
        fn tokens(s: &str) -> Vec<&str> {
            s.split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
                .filter(|t| !t.is_empty())
                .collect()
        }
        let is_rpm = |t: &str| {
            matches!(
                t,
                "fedora" | "rhel" | "centos" | "rocky" | "almalinux" | "opensuse" | "opensuse-tumbleweed"
                    | "opensuse-leap" | "suse" | "sles" | "mageia" | "ol" | "amzn"
            )
        };
        let is_deb = |t: &str| {
            matches!(
                t,
                "debian" | "ubuntu" | "linuxmint" | "pop" | "elementary" | "kali" | "zorin" | "raspbian"
            )
        };
        if tokens(&id).into_iter().any(is_rpm) {
            return LinuxPackageFormat::Rpm;
        }
        if tokens(&id).into_iter().any(is_deb) {
            return LinuxPackageFormat::Deb;
        }
        let like_tokens = tokens(&id_like);
        if like_tokens.iter().copied().any(is_rpm) && !like_tokens.iter().copied().any(is_deb) {
            return LinuxPackageFormat::Rpm;
        }
        if like_tokens.iter().copied().any(is_deb) {
            return LinuxPackageFormat::Deb;
        }
    }
    if has_rpm && !has_dpkg {
        LinuxPackageFormat::Rpm
    } else {
        LinuxPackageFormat::Deb
    }
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn detect_linux_package_format() -> LinuxPackageFormat {
    let os_release = std::fs::read_to_string("/etc/os-release").ok();
    let has_bin = |name: &str| {
        std::env::var_os("PATH").is_some_and(|paths| {
            std::env::split_paths(&paths).any(|dir| dir.join(name).is_file())
        })
    };
    detect_linux_format_from(os_release.as_deref(), has_bin("dpkg"), has_bin("rpm"))
}

/// Strict SemVer 2.0.0 version representation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub core: [u64; 3],
    pub pre: Vec<String>,
}

impl SemVer {
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let stripped = trimmed.strip_prefix('v').unwrap_or(trimmed);
        if stripped.is_empty() {
            return None;
        }
        let version = match stripped.split_once('+') {
            Some((before, build)) => {
                if build.is_empty()
                    || build
                        .split('.')
                        .any(|seg| seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
                {
                    return None;
                }
                before
            }
            None => stripped,
        };
        let (core_str, pre_opt) = match version.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (version, None),
        };
        let mut core_parts = core_str.split('.');
        let major = parse_semver_uint(core_parts.next()?)?;
        let minor = parse_semver_uint(core_parts.next()?)?;
        let patch = parse_semver_uint(core_parts.next()?)?;
        if core_parts.next().is_some() {
            return None;
        }
        let mut pre = Vec::new();
        if let Some(pre_str) = pre_opt {
            if pre_str.is_empty() {
                return None;
            }
            for ident in pre_str.split('.') {
                if ident.is_empty()
                    || !ident.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                {
                    return None;
                }
                if is_ascii_digits(ident) && ident.len() > 1 && ident.starts_with('0') {
                    return None;
                }
                pre.push(ident.to_owned());
            }
        }
        Some(Self {
            core: [major, minor, patch],
            pre,
        })
    }

    pub fn is_dev_build(&self) -> bool {
        self.core == [0, 0, 0] || self.pre.first().is_some_and(|p| p.eq_ignore_ascii_case("dev"))
    }

    /// Sealed public releases start at `0.1.0`; `0.0.x` internal/proof builds and `-dev` tags
    /// are excluded from release discovery.
    pub fn is_sealed_release(&self) -> bool {
        !(self.core[0] == 0 && self.core[1] == 0) && !self.is_dev_build()
    }

    pub fn normalized(&self) -> String {
        if self.pre.is_empty() {
            format!("{}.{}.{}", self.core[0], self.core[1], self.core[2])
        } else {
            format!("{}.{}.{}-{}", self.core[0], self.core[1], self.core[2], self.pre.join("."))
        }
    }
}

fn is_ascii_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn parse_semver_uint(part: &str) -> Option<u64> {
    if !is_ascii_digits(part) || (part.len() > 1 && part.starts_with('0')) {
        return None;
    }
    part.parse::<u64>().ok()
}

fn compare_prerelease_ident(a: &str, b: &str) -> Ordering {
    match (is_ascii_digits(a), is_ascii_digits(b)) {
        (true, true) => {
            let a_trim = a.trim_start_matches('0');
            let b_trim = b.trim_start_matches('0');
            a_trim.len().cmp(&b_trim.len()).then_with(|| a_trim.cmp(b_trim))
        }
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => a.cmp(b),
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        self.core
            .cmp(&other.core)
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => {
                    for (a, b) in self.pre.iter().zip(other.pre.iter()) {
                        let ord = compare_prerelease_ident(a, b);
                        if ord != Ordering::Equal {
                            return ord;
                        }
                    }
                    self.pre.len().cmp(&other.pre.len())
                }
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Returns `true` when `release` is a sealed SemVer 2.0.0 release strictly newer than `current`.
/// Development builds (`0.0.0` or `-dev`) never false-trigger updates.
pub fn is_newer_version(release: &str, current: &str) -> bool {
    let (Some(r), Some(c)) = (SemVer::parse(release), SemVer::parse(current)) else {
        return false;
    };
    if c.is_dev_build() || !r.is_sealed_release() {
        return false;
    }
    r > c
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubRelease {
    pub tag_name: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub assets: Vec<GitHubAsset>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubAsset {
    pub name: String,
    pub browser_download_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ManifestFile {
    pub path: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ReleaseManifest {
    pub schema: u32,
    pub files: Vec<ManifestFile>,
}

/// Picks the highest eligible release for `channel` from a GitHub Releases payload.
pub fn select_release_for_channel<'a>(
    releases: &'a [GitHubRelease],
    channel: Channel,
) -> Option<(&'a GitHubRelease, SemVer)> {
    let mut best: Option<(&'a GitHubRelease, SemVer)> = None;
    for release in releases {
        if release.draft {
            continue;
        }
        let Some(ver) = SemVer::parse(&release.tag_name) else {
            continue;
        };
        if !ver.is_sealed_release() {
            continue;
        }
        if channel == Channel::Stable && (release.prerelease || !ver.pre.is_empty()) {
            continue;
        }
        if best.as_ref().is_none_or(|(_, current)| ver > *current) {
            best = Some((release, ver));
        }
    }
    best
}

/// Verifies the raw 64-byte Ed25519 signature over the exact `release-manifest.json` bytes
/// before parsing JSON.
pub fn verify_manifest_signature(
    manifest_bytes: &[u8],
    sig_bytes: &[u8],
    public_key: &[u8; 32],
) -> Result<ReleaseManifest, String> {
    if sig_bytes.len() != SIGNATURE_BYTES {
        return Err("invalid_signature".into());
    }
    UnparsedPublicKey::new(&ED25519, public_key)
        .verify(manifest_bytes, sig_bytes)
        .map_err(|_| "invalid_signature".to_string())?;
    let manifest: ReleaseManifest =
        serde_json::from_slice(manifest_bytes).map_err(|_| "invalid_manifest".to_string())?;
    if manifest.schema != 1 {
        return Err("unsupported_manifest_schema".into());
    }
    Ok(manifest)
}

/// Locates and validates the target platform asset entry inside a verified `release-manifest.json`.
pub fn find_manifest_asset<'a>(
    manifest: &'a ReleaseManifest,
    asset_name: &str,
) -> Result<&'a ManifestFile, String> {
    let entry = manifest
        .files
        .iter()
        .find(|file| file.path == asset_name)
        .ok_or_else(|| "asset_not_in_manifest".to_string())?;
    if entry.bytes == 0 || entry.bytes > MAX_ASSET_BYTES {
        return Err("invalid_asset_size".into());
    }
    if entry.sha256.len() != 64 || !entry.sha256.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err("invalid_asset_digest".into());
    }
    Ok(entry)
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Computes SHA-256 and exact byte length of a regular file (refusing symlinks on Unix).
pub fn verify_file_integrity(path: &Path, expected_bytes: u64, expected_sha256: &str) -> Result<(), String> {
    let mut file = open_regular_read(path).map_err(|_| "staged_file_missing".to_string())?;
    let mut hasher = Sha256Context::new(&SHA256);
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = file.read(&mut buf).map_err(|_| "storage_unavailable".to_string())?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > expected_bytes {
            return Err("size_mismatch".into());
        }
        hasher.update(&buf[..n]);
    }
    if total != expected_bytes {
        return Err("size_mismatch".into());
    }
    let digest = hex_lower(hasher.finish().as_ref());
    if digest != expected_sha256 {
        return Err("checksum_mismatch".into());
    }
    Ok(())
}

fn open_regular_read(path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(not(unix))]
    {
        let meta = std::fs::symlink_metadata(path)?;
        if !meta.file_type().is_file() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
        }
    }
    let file = opts.open(path)?;
    if !file.metadata()?.file_type().is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
    }
    Ok(file)
}

fn open_private_new_write(path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW).mode(0o600);
    }
    let file = opts.open(path)?;
    if !file.metadata()?.file_type().is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
    }
    Ok(file)
}

fn write_atomic_private(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        ensure_private_dir(parent)?;
    }
    static WRITE_SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = WRITE_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
    let tmp = dest.with_file_name(format!(
        ".{}.{}-{seq}.tmp",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("updater"),
        std::process::id()
    ));
    let write_res = (|| -> std::io::Result<()> {
        let mut file = open_private_new_write(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err("storage_unavailable".into());
    }
    if std::fs::rename(&tmp, dest).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err("storage_unavailable".into());
    }
    Ok(())
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|_| "storage_unavailable".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn validate_remote_url(raw: &str, test_origin: Option<&Url>) -> Result<Url, String> {
    if raw.is_empty() || raw.len() > 8192 || raw.chars().any(|c| c.is_control()) {
        return Err("invalid_url".into());
    }
    let parsed = Url::parse(raw).map_err(|_| "invalid_url")?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("forbidden_url".into());
    }
    if let Some(origin) = test_origin
        && parsed.scheme() == origin.scheme()
        && parsed.host_str() == origin.host_str()
        && parsed.port_or_known_default() == origin.port_or_known_default()
    {
        return Ok(parsed);
    }
    if parsed.scheme() != "https" {
        return Err("https_required".into());
    }
    match parsed.host() {
        Some(url::Host::Domain(domain))
            if !domain.eq_ignore_ascii_case("localhost")
                && !domain.ends_with(".localhost")
                && !domain.ends_with(".local") =>
        {
            Ok(parsed)
        }
        _ => Err("forbidden_url".into()),
    }
}

fn updater_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_connect(Some(Duration::from_secs(15)))
            .timeout_recv_response(Some(Duration::from_secs(30)))
            .timeout_per_read(Some(Duration::from_secs(60)))
            .build()
            .into()
    })
}

fn http_get_follow(
    initial_url: &str,
    accept: &str,
    user_agent: &str,
    test_origin: Option<&Url>,
) -> Result<ureq::http::Response<ureq::Body>, String> {
    let mut current = validate_remote_url(initial_url, test_origin)?;
    for _ in 0..=MAX_REDIRECTS {
        let response = updater_agent()
            .get(current.as_str())
            .header("Accept", accept)
            .header("User-Agent", user_agent)
            .call()
            .map_err(|_| "network_unreachable".to_string())?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let loc = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "invalid_redirect".to_string())?;
            let resolved = current.join(loc).map_err(|_| "invalid_redirect")?;
            current = validate_remote_url(resolved.as_str(), test_origin)?;
            continue;
        }
        if status != 200 {
            return Err(format!("http_{status}"));
        }
        return Ok(response);
    }
    Err("too_many_redirects".into())
}

fn read_bounded_bytes(mut reader: impl Read, max_bytes: u64) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|_| "network_unreachable".to_string())?;
        if n == 0 {
            break;
        }
        if (out.len() as u64).saturating_add(n as u64) > max_bytes {
            return Err("response_too_large".into());
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sanitize_version_dir(version: &str) -> String {
    let cleaned: String = version
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .take(64)
        .collect();
    if cleaned.is_empty() || cleaned.starts_with('.') {
        "release".to_owned()
    } else {
        cleaned
    }
}

fn trim_release_notes(raw: Option<String>) -> String {
    let text = raw.unwrap_or_default();
    if text.chars().count() <= MAX_RELEASE_NOTES_CHARS {
        text
    } else {
        text.chars().take(MAX_RELEASE_NOTES_CHARS).collect()
    }
}

#[derive(Debug, Clone)]
struct PendingDownload {
    version: String,
    asset_name: String,
    download_url: String,
    expected_bytes: u64,
    expected_sha256: String,
}

struct BusyGuard<'a>(&'a AtomicBool);
impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, AtomicOrdering::Release);
    }
}

/// Stateful Portico Desktop updater service.
pub struct Updater {
    data_dir: PathBuf,
    cache_dir: PathBuf,
    target: PlatformTarget,
    public_key: [u8; 32],
    api_origin: String,
    test_origin: Option<Url>,
    state: Mutex<UpdateState>,
    pending: Mutex<Option<PendingDownload>>,
    busy: AtomicBool,
}

impl Updater {
    pub fn new(current_version: String, data_dir: PathBuf, cache_dir: PathBuf) -> Self {
        let env_origin = std::env::var(TEST_ORIGIN_ENV).ok().filter(|v| !v.trim().is_empty());
        Self::with_config(
            current_version,
            data_dir,
            cache_dir,
            PlatformTarget::current(),
            RELEASE_PUBLIC_KEY,
            env_origin,
        )
    }

    pub fn with_config(
        current_version: String,
        data_dir: PathBuf,
        cache_dir: PathBuf,
        target: PlatformTarget,
        public_key: [u8; 32],
        origin_override: Option<String>,
    ) -> Self {
        let prefs = load_prefs(&data_dir.join(PREFS_FILE), target);
        let is_dev = SemVer::parse(&current_version).is_none_or(|v| v.is_dev_build());
        let (api_origin, test_origin) = match origin_override.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(override_str) => {
                let trimmed = override_str.trim_end_matches('/').to_owned();
                let parsed = Url::parse(&trimmed).ok();
                (trimmed, parsed)
            }
            None => (DEFAULT_API_ORIGIN.to_owned(), None),
        };
        let state = UpdateState {
            current_version,
            is_dev_build: is_dev,
            platform: target.label().to_owned(),
            install_mode: target.default_install_mode(),
            prefs,
            phase: UpdatePhase::Idle,
            available: None,
            progress: None,
            verified_path: None,
            checked_at_ms: None,
            error: None,
        };
        Self {
            data_dir,
            cache_dir,
            target,
            public_key,
            api_origin,
            test_origin,
            state: Mutex::new(state),
            pending: Mutex::new(None),
            busy: AtomicBool::new(false),
        }
    }

    pub fn state(&self) -> UpdateState {
        self.state.lock().map(|g| g.clone()).unwrap_or_else(|e| e.into_inner().clone())
    }

    pub fn set_prefs(&self, patch: UpdatePrefsPatch) -> Result<UpdateState, String> {
        let mut guard = self.state.lock().map_err(|_| "updater_unavailable".to_string())?;
        let channel_changed = patch.channel.is_some_and(|ch| ch != guard.prefs.channel);
        if let Some(channel) = patch.channel {
            guard.prefs.channel = channel;
        }
        if let Some(auto_check) = patch.auto_check {
            guard.prefs.auto_check = auto_check;
        }
        if let Some(auto_install) = patch.auto_install {
            guard.prefs.auto_install = auto_install;
        }
        if let Some(dismissed) = patch.dismissed_version {
            guard.prefs.dismissed_version = dismissed.filter(|v| !v.trim().is_empty());
        }
        if channel_changed {
            guard.prefs.dismissed_version = None;
            guard.phase = UpdatePhase::Idle;
            guard.available = None;
            guard.progress = None;
            guard.verified_path = None;
            guard.error = None;
            if let Ok(mut pending) = self.pending.lock() {
                *pending = None;
            }
        }
        let encoded = serde_json::to_vec_pretty(&guard.prefs).map_err(|_| "storage_unavailable".to_string())?;
        let snapshot = guard.clone();
        drop(guard);
        write_atomic_private(&self.data_dir.join(PREFS_FILE), &encoded)?;
        Ok(snapshot)
    }

    fn acquire_busy(&self) -> Result<BusyGuard<'_>, String> {
        if self
            .busy
            .compare_exchange(false, true, AtomicOrdering::AcqRel, AtomicOrdering::Acquire)
            .is_err()
        {
            return Err("update_in_progress".into());
        }
        Ok(BusyGuard(&self.busy))
    }

    /// Checks GitHub Releases for the configured channel, verifies `release-manifest.sig`
    /// with the pinned Ed25519 public key, and optionally downloads & verifies the platform asset.
    pub fn check(&self, download_if_available: Option<bool>) -> Result<UpdateState, String> {
        let _guard = self.acquire_busy()?;
        let (channel, current_version, auto_install) = {
            let mut st = self.state.lock().map_err(|_| "updater_unavailable".to_string())?;
            st.phase = UpdatePhase::Checking;
            st.error = None;
            st.progress = None;
            (st.prefs.channel, st.current_version.clone(), st.prefs.auto_install)
        };
        let should_download = download_if_available.unwrap_or(auto_install);

        match self.check_inner(channel, &current_version, should_download) {
            Ok(state) => Ok(state),
            Err(err) => {
                let mut st = self.state.lock().map_err(|_| "updater_unavailable".to_string())?;
                st.phase = UpdatePhase::Error;
                st.progress = None;
                st.checked_at_ms = Some(now_ms());
                st.error = Some(err.clone());
                Err(err)
            }
        }
    }

    fn check_inner(
        &self,
        channel: Channel,
        current_version: &str,
        should_download: bool,
    ) -> Result<UpdateState, String> {
        let user_agent = format!("Portico-Desktop/{current_version}");
        let releases = self.fetch_releases(channel, &user_agent)?;
        let Some((release, semver)) = select_release_for_channel(&releases, channel) else {
            return self.mark_up_to_date();
        };
        if !is_newer_version(&release.tag_name, current_version) {
            return self.mark_up_to_date();
        }
        let asset_name = self.target.asset_name().ok_or_else(|| "unsupported_platform".to_string())?;
        let manifest_asset = release
            .assets
            .iter()
            .find(|a| a.name == MANIFEST_ASSET_NAME)
            .ok_or_else(|| "manifest_missing".to_string())?;
        let sig_asset = release
            .assets
            .iter()
            .find(|a| a.name == SIGNATURE_ASSET_NAME)
            .ok_or_else(|| "signature_missing".to_string())?;
        let target_asset = release
            .assets
            .iter()
            .find(|a| a.name == asset_name)
            .ok_or_else(|| "asset_missing".to_string())?;

        // Validate download URL before accepting the release.
        let _ = validate_remote_url(&target_asset.browser_download_url, self.test_origin.as_ref())?;

        let mut manifest_resp = http_get_follow(
            &manifest_asset.browser_download_url,
            "application/octet-stream",
            &user_agent,
            self.test_origin.as_ref(),
        )?;
        let manifest_bytes = read_bounded_bytes(manifest_resp.body_mut().as_reader(), MAX_MANIFEST_BYTES)?;

        let mut sig_resp = http_get_follow(
            &sig_asset.browser_download_url,
            "application/octet-stream",
            &user_agent,
            self.test_origin.as_ref(),
        )?;
        let sig_bytes = read_bounded_bytes(sig_resp.body_mut().as_reader(), 128)?;

        let manifest = verify_manifest_signature(&manifest_bytes, &sig_bytes, &self.public_key)?;
        let manifest_entry = find_manifest_asset(&manifest, asset_name)?;

        let version = semver.normalized();
        let available = AvailableRelease {
            version: version.clone(),
            tag: release.tag_name.clone(),
            name: release.name.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| release.tag_name.clone()),
            notes: trim_release_notes(release.body.clone()),
            release_url: release.html_url.clone(),
            published_at: release.published_at.clone().unwrap_or_default(),
            prerelease: release.prerelease || !semver.pre.is_empty(),
            asset_name: asset_name.to_owned(),
            asset_bytes: manifest_entry.bytes,
            asset_sha256: manifest_entry.sha256.clone(),
        };
        let pending = PendingDownload {
            version: version.clone(),
            asset_name: asset_name.to_owned(),
            download_url: target_asset.browser_download_url.clone(),
            expected_bytes: manifest_entry.bytes,
            expected_sha256: manifest_entry.sha256.clone(),
        };
        if let Ok(mut slot) = self.pending.lock() {
            *slot = Some(pending.clone());
        }

        let staged_path = self.staged_asset_path(&pending.version, &pending.asset_name);
        if verify_file_integrity(&staged_path, pending.expected_bytes, &pending.expected_sha256).is_ok() {
            return self.mark_ready(available, staged_path);
        }

        if !should_download {
            let mut st = self.state.lock().map_err(|_| "updater_unavailable".to_string())?;
            st.phase = UpdatePhase::Available;
            st.available = Some(available);
            st.progress = None;
            st.verified_path = None;
            st.checked_at_ms = Some(now_ms());
            st.error = None;
            return Ok(st.clone());
        }

        {
            let mut st = self.state.lock().map_err(|_| "updater_unavailable".to_string())?;
            st.available = Some(available.clone());
            st.phase = UpdatePhase::Downloading;
            st.progress = Some(DownloadProgress {
                downloaded_bytes: 0,
                total_bytes: pending.expected_bytes,
            });
            st.error = None;
        }
        let downloaded = self.download_and_verify(&pending, &user_agent)?;
        self.mark_ready(available, downloaded)
    }

    fn fetch_releases(&self, channel: Channel, user_agent: &str) -> Result<Vec<GitHubRelease>, String> {
        let path = match channel {
            Channel::Stable => STABLE_RELEASES_PATH,
            Channel::Nightly => NIGHTLY_RELEASES_PATH,
        };
        let url = format!("{}{path}", self.api_origin);
        let mut resp = http_get_follow(&url, "application/vnd.github+json", user_agent, self.test_origin.as_ref())?;
        let body = read_bounded_bytes(resp.body_mut().as_reader(), MAX_RELEASES_JSON_BYTES)?;
        match channel {
            Channel::Stable => {
                let single: GitHubRelease =
                    serde_json::from_slice(&body).map_err(|_| "invalid_release_payload".to_string())?;
                Ok(vec![single])
            }
            Channel::Nightly => serde_json::from_slice::<Vec<GitHubRelease>>(&body)
                .map_err(|_| "invalid_release_payload".to_string()),
        }
    }

    fn mark_up_to_date(&self) -> Result<UpdateState, String> {
        if let Ok(mut slot) = self.pending.lock() {
            *slot = None;
        }
        let mut st = self.state.lock().map_err(|_| "updater_unavailable".to_string())?;
        st.phase = UpdatePhase::UpToDate;
        st.available = None;
        st.progress = None;
        st.verified_path = None;
        st.checked_at_ms = Some(now_ms());
        st.error = None;
        Ok(st.clone())
    }

    fn mark_ready(&self, available: AvailableRelease, verified_path: PathBuf) -> Result<UpdateState, String> {
        let mut st = self.state.lock().map_err(|_| "updater_unavailable".to_string())?;
        st.phase = UpdatePhase::Ready;
        st.available = Some(available);
        st.progress = None;
        st.verified_path = Some(verified_path.to_string_lossy().into_owned());
        st.checked_at_ms = Some(now_ms());
        st.error = None;
        Ok(st.clone())
    }

    fn updates_root(&self) -> PathBuf {
        self.cache_dir.join(UPDATES_CACHE_DIR)
    }

    fn staged_asset_path(&self, version: &str, asset_name: &str) -> PathBuf {
        self.updates_root()
            .join(sanitize_version_dir(version))
            .join(asset_name)
    }

    fn prune_old_staged(&self, keep_version_dir: &str) {
        let root = self.updates_root();
        let Ok(entries) = std::fs::read_dir(&root) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else { continue };
            if name_str == keep_version_dir || name_str.starts_with('.') {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(path);
            }
        }
    }

    fn download_and_verify(&self, pending: &PendingDownload, user_agent: &str) -> Result<PathBuf, String> {
        let root = self.updates_root();
        ensure_private_dir(&root)?;
        let version_dir_name = sanitize_version_dir(&pending.version);
        let version_dir = root.join(&version_dir_name);
        ensure_private_dir(&version_dir)?;

        static PART_SEQ: AtomicU64 = AtomicU64::new(1);
        let seq = PART_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
        let part_path = root.join(format!(
            ".{}.{}-{seq}.part",
            pending.asset_name,
            std::process::id()
        ));

        let mut resp = http_get_follow(
            &pending.download_url,
            "application/octet-stream",
            user_agent,
            self.test_origin.as_ref(),
        )?;

        let stream_res = (|| -> Result<String, String> {
            let mut out = open_private_new_write(&part_path).map_err(|_| "storage_unavailable".to_string())?;
            let mut reader = resp.body_mut().as_reader();
            let mut hasher = Sha256Context::new(&SHA256);
            let mut buf = [0u8; 64 * 1024];
            let mut written: u64 = 0;
            let mut last_reported: u64 = 0;
            loop {
                let n = reader.read(&mut buf).map_err(|_| "network_unreachable".to_string())?;
                if n == 0 {
                    break;
                }
                written = written.saturating_add(n as u64);
                if written > pending.expected_bytes {
                    return Err("size_mismatch".into());
                }
                out.write_all(&buf[..n]).map_err(|_| "storage_unavailable".to_string())?;
                hasher.update(&buf[..n]);
                if written.saturating_sub(last_reported) >= 256 * 1024 || written == pending.expected_bytes {
                    last_reported = written;
                    if let Ok(mut st) = self.state.lock() {
                        st.progress = Some(DownloadProgress {
                            downloaded_bytes: written,
                            total_bytes: pending.expected_bytes,
                        });
                    }
                }
            }
            if let Ok(mut st) = self.state.lock() {
                st.phase = UpdatePhase::Verifying;
            }
            if written != pending.expected_bytes {
                return Err("size_mismatch".into());
            }
            out.sync_all().map_err(|_| "storage_unavailable".to_string())?;
            Ok(hex_lower(hasher.finish().as_ref()))
        })();

        let actual_sha256 = match stream_res {
            Ok(hash) => hash,
            Err(err) => {
                let _ = std::fs::remove_file(&part_path);
                return Err(err);
            }
        };
        if actual_sha256 != pending.expected_sha256 {
            let _ = std::fs::remove_file(&part_path);
            return Err("checksum_mismatch".into());
        }

        let dest = version_dir.join(&pending.asset_name);
        if dest.symlink_metadata().is_ok() {
            let _ = std::fs::remove_file(&dest);
        }
        if std::fs::rename(&part_path, &dest).is_err() {
            let _ = std::fs::remove_file(&part_path);
            return Err("storage_unavailable".into());
        }
        self.prune_old_staged(&version_dir_name);
        Ok(dest)
    }

    /// Downloads (if not yet staged), re-verifies SHA-256 + byte length, and applies the update
    /// using the current platform's native upgrade flow.
    pub fn install(&self) -> Result<(UpdateState, InstallOutcome), String> {
        let _guard = self.acquire_busy()?;
        let pending = self
            .pending
            .lock()
            .map_err(|_| "updater_unavailable".to_string())?
            .clone()
            .ok_or_else(|| "no_update_available".to_string())?;
        let current_version = self.state().current_version;
        let user_agent = format!("Portico-Desktop/{current_version}");

        let staged_path = self.staged_asset_path(&pending.version, &pending.asset_name);
        let verified_path = match verify_file_integrity(&staged_path, pending.expected_bytes, &pending.expected_sha256) {
            Ok(()) => staged_path,
            Err(_) => {
                {
                    let mut st = self.state.lock().map_err(|_| "updater_unavailable".to_string())?;
                    st.phase = UpdatePhase::Downloading;
                    st.progress = Some(DownloadProgress {
                        downloaded_bytes: 0,
                        total_bytes: pending.expected_bytes,
                    });
                    st.error = None;
                }
                match self.download_and_verify(&pending, &user_agent) {
                    Ok(path) => path,
                    Err(err) => {
                        let mut st = self.state.lock().map_err(|_| "updater_unavailable".to_string())?;
                        st.phase = UpdatePhase::Error;
                        st.progress = None;
                        st.error = Some(err.clone());
                        return Err(err);
                    }
                }
            }
        };

        // Re-verify immediately before executing/opening to eliminate TOCTOU tampering.
        verify_file_integrity(&verified_path, pending.expected_bytes, &pending.expected_sha256)?;

        let outcome = apply_verified_package(&verified_path, &self.updates_root())?;
        let mut st = self.state.lock().map_err(|_| "updater_unavailable".to_string())?;
        st.verified_path = Some(verified_path.to_string_lossy().into_owned());
        st.progress = None;
        st.error = None;
        match &outcome {
            InstallOutcome::Restarting => {
                st.phase = UpdatePhase::Installing;
            }
            InstallOutcome::OpenPath(_) => {
                st.install_mode = InstallMode::Manual;
                st.phase = UpdatePhase::ManualRequired;
            }
        }
        Ok((st.clone(), outcome))
    }
}

fn load_prefs(path: &Path, target: PlatformTarget) -> UpdatePrefs {
    let Ok(bytes) = std::fs::read(path) else {
        return UpdatePrefs::defaults_for(target);
    };
    serde_json::from_slice(&bytes).unwrap_or_else(|_| UpdatePrefs::defaults_for(target))
}

#[cfg(any(target_os = "windows", test))]
fn windows_nsis_helper_script() -> &'static str {
    concat!(
        "$ErrorActionPreference = 'SilentlyContinue'\r\n",
        "$waitPid = [int]$env:PORTICO_WAIT_PID\r\n",
        "for ($i = 0; $i -lt 120; $i++) {\r\n",
        "  if (-not (Get-Process -Id $waitPid -ErrorAction SilentlyContinue)) { break }\r\n",
        "  Start-Sleep -Milliseconds 250\r\n",
        "}\r\n",
        "$p = Start-Process -FilePath $env:PORTICO_INSTALLER -ArgumentList '/S' -Wait -PassThru\r\n",
        "if ($p -and $p.ExitCode -eq 0 -and $env:PORTICO_RELAUNCH_EXE -and (Test-Path -LiteralPath $env:PORTICO_RELAUNCH_EXE)) {\r\n",
        "  Start-Process -FilePath $env:PORTICO_RELAUNCH_EXE\r\n",
        "}\r\n",
        "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue\r\n",
    )
}

#[cfg(any(target_os = "macos", test))]
fn macos_app_bundle_from_exe(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let app_dir = contents_dir.parent()?;
    let name = app_dir.file_name()?.to_str()?;
    name.ends_with(".app").then(|| app_dir.to_path_buf())
}

/// Checks that an XML `Info.plist` declares `CFBundleIdentifier == tv.getportico.desktop`.
#[cfg(any(target_os = "macos", test))]
fn verify_macos_bundle_id(plist_xml: &str) -> bool {
    let key_tag = "<key>CFBundleIdentifier</key>";
    let Some(idx) = plist_xml.find(key_tag) else {
        return false;
    };
    let rest = plist_xml[idx + key_tag.len()..].trim_start();
    let Some(after_open) = rest.strip_prefix("<string>") else {
        return false;
    };
    let Some(end) = after_open.find("</string>") else {
        return false;
    };
    after_open[..end].trim() == MACOS_BUNDLE_ID
}

#[cfg(any(target_os = "macos", test))]
fn macos_swap_helper_script() -> &'static str {
    concat!(
        "pid=\"$PORTICO_WAIT_PID\"\n",
        "app=\"$PORTICO_APP_PATH\"\n",
        "staged=\"$PORTICO_STAGED_APP\"\n",
        "backup=\"$PORTICO_BACKUP_APP\"\n",
        "i=0\n",
        "while [ \"$i\" -lt 120 ]; do\n",
        "  kill -0 \"$pid\" 2>/dev/null || break\n",
        "  sleep 0.25\n",
        "  i=$((i + 1))\n",
        "done\n",
        "rm -rf \"$backup\"\n",
        "if mv \"$app\" \"$backup\"; then\n",
        "  if mv \"$staged\" \"$app\"; then\n",
        "    rm -rf \"$backup\"\n",
        "    open -a \"$app\"\n",
        "    exit 0\n",
        "  else\n",
        "    mv \"$backup\" \"$app\" 2>/dev/null || true\n",
        "  fi\n",
        "fi\n",
        "rm -rf \"$staged\"\n",
        "exit 1\n",
    )
}

#[cfg(target_os = "windows")]
fn apply_verified_package(verified_path: &Path, work_root: &Path) -> Result<InstallOutcome, String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;

    ensure_private_dir(work_root)?;
    let script_path = work_root.join(format!("apply-update-{}.ps1", std::process::id()));
    write_atomic_private(&script_path, windows_nsis_helper_script().as_bytes())?;

    let mut cmd = Command::new("powershell.exe");
    cmd.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&script_path)
        .env("PORTICO_WAIT_PID", std::process::id().to_string())
        .env("PORTICO_INSTALLER", verified_path);
    if let Ok(exe) = std::env::current_exe() {
        cmd.env("PORTICO_RELAUNCH_EXE", exe);
    }
    cmd.spawn().map_err(|_| "installer_launch_failed".to_string())?;
    Ok(InstallOutcome::Restarting)
}

#[cfg(target_os = "macos")]
fn apply_verified_package(verified_path: &Path, work_root: &Path) -> Result<InstallOutcome, String> {
    use std::process::{Command, Stdio};

    let Ok(current_exe) = std::env::current_exe() else {
        return Ok(InstallOutcome::OpenPath(verified_path.to_path_buf()));
    };
    let Some(app_bundle) = macos_app_bundle_from_exe(&current_exe) else {
        return Ok(InstallOutcome::OpenPath(verified_path.to_path_buf()));
    };
    let Some(parent_dir) = app_bundle.parent() else {
        return Ok(InstallOutcome::OpenPath(verified_path.to_path_buf()));
    };

    // Probe write permission in the parent directory (e.g. /Applications or ~/Applications).
    let probe = parent_dir.join(format!(".portico-update-probe-{}", std::process::id()));
    let writable = open_private_new_write(&probe).is_ok();
    let _ = std::fs::remove_file(&probe);
    if !writable {
        return Ok(InstallOutcome::OpenPath(verified_path.to_path_buf()));
    }

    ensure_private_dir(work_root)?;
    static MOUNT_SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = MOUNT_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
    let mount_dir = work_root.join(format!("mnt-{}-{seq}", std::process::id()));
    ensure_private_dir(&mount_dir)?;

    let attach = Command::new("hdiutil")
        .args(["attach", "-nobrowse", "-readonly", "-plist", "-mountpoint"])
        .arg(&mount_dir)
        .arg(verified_path)
        .output()
        .map_err(|_| "dmg_mount_failed".to_string())?;
    if !attach.status.success() {
        let _ = std::fs::remove_dir_all(&mount_dir);
        return Err("dmg_mount_failed".into());
    }

    let detach = || {
        let _ = Command::new("hdiutil")
            .args(["detach", "-force"])
            .arg(&mount_dir)
            .output();
        let _ = std::fs::remove_dir_all(&mount_dir);
    };

    let mounted_app = mount_dir.join("Portico.app");
    let info_plist = mounted_app.join("Contents").join("Info.plist");
    let bundle_exec = mounted_app.join("Contents").join("MacOS").join("portico-desktop");
    if !mounted_app.is_dir() || !info_plist.is_file() || !bundle_exec.is_file() {
        detach();
        return Err("invalid_dmg_contents".into());
    }

    let plist_out = Command::new("plutil")
        .args(["-convert", "xml1", "-o", "-"])
        .arg(&info_plist)
        .output()
        .map_err(|_| {
            detach();
            "invalid_bundle_metadata".to_string()
        })?;
    let plist_xml = String::from_utf8_lossy(&plist_out.stdout);
    if !plist_out.status.success() || !verify_macos_bundle_id(&plist_xml) {
        detach();
        return Err("bundle_identifier_mismatch".into());
    }

    let staged_app = parent_dir.join(format!(".Portico.app.update-{}", std::process::id()));
    let backup_app = parent_dir.join(format!(".Portico.app.backup-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&staged_app);
    let copy_status = Command::new("ditto")
        .arg(&mounted_app)
        .arg(&staged_app)
        .status()
        .map_err(|_| {
            detach();
            "stage_copy_failed".to_string()
        })?;
    detach();
    if !copy_status.success() {
        let _ = std::fs::remove_dir_all(&staged_app);
        return Err("stage_copy_failed".into());
    }

    let spawn = Command::new("/bin/sh")
        .args(["-c", macos_swap_helper_script()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env("PORTICO_WAIT_PID", std::process::id().to_string())
        .env("PORTICO_APP_PATH", &app_bundle)
        .env("PORTICO_STAGED_APP", &staged_app)
        .env("PORTICO_BACKUP_APP", &backup_app)
        .spawn();
    if spawn.is_err() {
        let _ = std::fs::remove_dir_all(&staged_app);
        return Err("installer_launch_failed".into());
    }
    Ok(InstallOutcome::Restarting)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn apply_verified_package(verified_path: &Path, _work_root: &Path) -> Result<InstallOutcome, String> {
    Ok(InstallOutcome::OpenPath(verified_path.to_path_buf()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::net::TcpListener;

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(1);
        let dir = std::env::temp_dir().join(format!(
            "portico-updater-{label}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, AtomicOrdering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn test_keypair() -> (Ed25519KeyPair, [u8; 32]) {
        let seed = [0x42u8; 32];
        let kp = Ed25519KeyPair::from_seed_unchecked(&seed).unwrap();
        let pub_bytes: [u8; 32] = kp.public_key().as_ref().try_into().unwrap();
        (kp, pub_bytes)
    }

    fn sha256_hex(data: &[u8]) -> String {
        let mut ctx = Sha256Context::new(&SHA256);
        ctx.update(data);
        hex_lower(ctx.finish().as_ref())
    }

    #[test]
    fn pinned_public_key_matches_trust_directory() {
        let checked_in: &[u8] = include_bytes!("../../../../trust/release-public-key.bin");
        assert_eq!(checked_in.len(), 32);
        assert_eq!(RELEASE_PUBLIC_KEY.as_slice(), checked_in);
    }

    #[test]
    fn semver_ordering_and_dev_build_guards() {
        // Basic precedence and prerelease ordering.
        assert!(is_newer_version("v0.1.0", "0.1.0-nightly.1"));
        assert!(is_newer_version("0.1.0-nightly.2", "0.1.0-nightly.1"));
        assert!(is_newer_version("0.1.0-nightly.10", "0.1.0-nightly.2"));
        assert!(is_newer_version("0.1.0-rc.1", "0.1.0-beta.9"));
        assert!(is_newer_version("0.2.0-nightly.1", "0.1.9"));
        assert!(!is_newer_version("0.1.0-nightly.1", "0.1.0"));
        assert!(!is_newer_version("0.1.0", "0.1.0"));
        assert!(!is_newer_version("0.1.0+build.99", "0.1.0+build.1"));

        // Dev builds and unsealed 0.0.x internal/proof builds never trigger updates.
        assert!(!is_newer_version("0.1.0", "0.0.0"));
        assert!(!is_newer_version("0.1.0", "0.0.0-dev"));
        assert!(!is_newer_version("0.2.0", "0.1.0-dev.1"));
        assert!(!is_newer_version("0.0.9", "0.0.1"));
        assert!(!is_newer_version("0.1.0-dev.2", "0.1.0-nightly.1"));

        // Invalid SemVer strings are rejected.
        assert!(SemVer::parse("01.0.0").is_none());
        assert!(SemVer::parse("1.2").is_none());
        assert!(SemVer::parse("1.2.3-").is_none());
        assert!(SemVer::parse("1.2.3-01").is_none());
    }

    #[test]
    fn channel_selection_distinguishes_stable_and_nightly() {
        let mk = |tag: &str, draft: bool, prerelease: bool| GitHubRelease {
            tag_name: tag.into(),
            name: Some(tag.into()),
            body: None,
            html_url: format!("https://github.com/PorticoMediaServer/portico/releases/tag/{tag}"),
            published_at: None,
            draft,
            prerelease,
            assets: vec![],
        };
        let releases = vec![
            mk("v0.0.5", false, false),
            mk("v0.1.0", false, false),
            mk("v0.2.0-nightly.1", false, true),
            mk("v0.2.0-nightly.2", false, true),
            mk("v0.2.0-nightly.3", true, true), // draft must be skipped
            mk("v0.3.0-dev.1", false, true),    // dev must be skipped
        ];

        let (stable, stable_ver) = select_release_for_channel(&releases, Channel::Stable).unwrap();
        assert_eq!(stable.tag_name, "v0.1.0");
        assert_eq!(stable_ver.normalized(), "0.1.0");

        let (nightly, nightly_ver) = select_release_for_channel(&releases, Channel::Nightly).unwrap();
        assert_eq!(nightly.tag_name, "v0.2.0-nightly.2");
        assert_eq!(nightly_ver.normalized(), "0.2.0-nightly.2");

        // When a stable release outranks the latest nightly, nightly picks the higher stable release.
        let mut with_stable = releases;
        with_stable.push(mk("v0.2.0", false, false));
        let (nightly2, _) = select_release_for_channel(&with_stable, Channel::Nightly).unwrap();
        assert_eq!(nightly2.tag_name, "v0.2.0");
    }

    #[test]
    fn platform_asset_and_linux_format_selection() {
        assert_eq!(
            PlatformTarget::WindowsX64.asset_name(),
            Some("Portico-Desktop-Windows-x64.exe")
        );
        assert_eq!(
            PlatformTarget::MacOsArm64.asset_name(),
            Some("Portico-Desktop-macOS-arm64.dmg")
        );
        assert_eq!(
            PlatformTarget::LinuxX64(LinuxPackageFormat::Deb).asset_name(),
            Some("portico-desktop-linux-x64.deb")
        );
        assert_eq!(
            PlatformTarget::LinuxX64(LinuxPackageFormat::Rpm).asset_name(),
            Some("portico-desktop-linux-x64.rpm")
        );
        assert_eq!(PlatformTarget::Unsupported.asset_name(), None);

        assert_eq!(
            detect_linux_format_from(Some("ID=ubuntu\nID_LIKE=debian\n"), true, false),
            LinuxPackageFormat::Deb
        );
        assert_eq!(
            detect_linux_format_from(Some("ID=fedora\nVERSION_ID=41\n"), false, true),
            LinuxPackageFormat::Rpm
        );
        assert_eq!(
            detect_linux_format_from(Some("ID=\"opensuse-tumbleweed\"\nID_LIKE=\"opensuse suse\"\n"), false, true),
            LinuxPackageFormat::Rpm
        );
        assert_eq!(
            detect_linux_format_from(None, false, true),
            LinuxPackageFormat::Rpm
        );
        assert_eq!(
            detect_linux_format_from(None, true, true),
            LinuxPackageFormat::Deb
        );
    }

    #[test]
    fn ed25519_manifest_signature_verification_rejects_tampering() {
        let (kp, pub_key) = test_keypair();
        let payload = b"fake-desktop-installer-payload";
        let manifest_json = serde_json::json!({
            "schema": 1,
            "files": [{
                "path": "Portico-Desktop-Windows-x64.exe",
                "bytes": payload.len(),
                "sha256": sha256_hex(payload),
            }]
        })
        .to_string();
        let sig = kp.sign(manifest_json.as_bytes());

        // Valid signature succeeds and finds the asset.
        let verified = verify_manifest_signature(manifest_json.as_bytes(), sig.as_ref(), &pub_key).unwrap();
        let asset = find_manifest_asset(&verified, "Portico-Desktop-Windows-x64.exe").unwrap();
        assert_eq!(asset.bytes, payload.len() as u64);

        // Tampered manifest bytes are rejected.
        let mut tampered = manifest_json.into_bytes();
        tampered[0] ^= 0x01;
        assert_eq!(
            verify_manifest_signature(&tampered, sig.as_ref(), &pub_key),
            Err("invalid_signature".into())
        );

        // Corrupted signature byte is rejected.
        let mut bad_sig = sig.as_ref().to_vec();
        bad_sig[10] ^= 0xff;
        assert_eq!(
            verify_manifest_signature(
                serde_json::to_vec(&verified).unwrap().as_slice(),
                &bad_sig,
                &pub_key
            ),
            Err("invalid_signature".into())
        );

        // Truncated signature is rejected.
        assert_eq!(
            verify_manifest_signature(b"{}", &[0u8; 32], &pub_key),
            Err("invalid_signature".into())
        );

        // Wrong public key is rejected.
        let other_key = [0x99u8; 32];
        assert_eq!(
            verify_manifest_signature(b"{}", sig.as_ref(), &other_key),
            Err("invalid_signature".into())
        );
    }

    #[test]
    fn url_validation_enforces_https_without_test_override() {
        assert!(validate_remote_url("https://api.github.com/repos/PorticoMediaServer/portico/releases/latest", None).is_ok());
        assert!(validate_remote_url("http://api.github.com/repos/PorticoMediaServer/portico/releases/latest", None).is_err());
        assert!(validate_remote_url("https://user:pass@api.github.com/x", None).is_err());
        assert!(validate_remote_url("https://127.0.0.1/x", None).is_err());
        assert!(validate_remote_url("https://localhost/x", None).is_err());
        assert!(validate_remote_url("file:///etc/passwd", None).is_err());

        let origin = Url::parse("http://127.0.0.1:4444").unwrap();
        assert!(validate_remote_url("http://127.0.0.1:4444/assets/app.deb", Some(&origin)).is_ok());
        assert!(validate_remote_url("http://127.0.0.1:5555/assets/app.deb", Some(&origin)).is_err());
    }

    #[test]
    fn macos_and_windows_platform_helpers_parse_cleanly() {
        let exe = Path::new("/Applications/Portico.app/Contents/MacOS/portico-desktop");
        assert_eq!(
            macos_app_bundle_from_exe(exe),
            Some(PathBuf::from("/Applications/Portico.app"))
        );
        assert_eq!(macos_app_bundle_from_exe(Path::new("/usr/bin/portico-desktop")), None);

        let good_plist = "<?xml version=\"1.0\"?>\n<plist>\n<dict>\n\t<key>CFBundleIdentifier</key>\n\t<string>tv.getportico.desktop</string>\n</dict>\n</plist>";
        let bad_plist = r#"<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>com.example.other</string></dict></plist>"#;
        assert!(verify_macos_bundle_id(good_plist));
        assert!(!verify_macos_bundle_id(bad_plist));

        assert!(windows_nsis_helper_script().contains("PORTICO_INSTALLER"));
        assert!(windows_nsis_helper_script().contains("'/S'"));
        assert!(macos_swap_helper_script().contains("PORTICO_STAGED_APP"));
        assert!(macos_swap_helper_script().contains("open -a"));
    }

    #[test]
    fn preferences_persist_across_restarts_and_channel_switch_resets_state() {
        let dir = temp_dir("prefs");
        let data = dir.join("data");
        let cache = dir.join("cache");

        let updater = Updater::with_config(
            "0.1.0".into(),
            data.clone(),
            cache.clone(),
            PlatformTarget::WindowsX64,
            RELEASE_PUBLIC_KEY,
            None,
        );
        let initial = updater.state();
        assert_eq!(initial.prefs.channel, Channel::Stable);
        assert!(initial.prefs.auto_check);
        assert!(initial.prefs.auto_install);
        assert_eq!(initial.install_mode, InstallMode::Silent);

        let updated = updater
            .set_prefs(UpdatePrefsPatch {
                channel: Some(Channel::Nightly),
                auto_check: Some(false),
                auto_install: Some(false),
                dismissed_version: Some(Some("0.2.0-nightly.1".into())),
            })
            .unwrap();
        assert_eq!(updated.prefs.channel, Channel::Nightly);
        assert!(!updated.prefs.auto_check);
        assert!(!updated.prefs.auto_install);
        // Switching channel clears dismissal so the new channel's updates are visible.
        assert_eq!(updated.prefs.dismissed_version, None);

        let with_dismiss = updater
            .set_prefs(UpdatePrefsPatch {
                dismissed_version: Some(Some("0.2.0-nightly.1".into())),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(with_dismiss.prefs.dismissed_version.as_deref(), Some("0.2.0-nightly.1"));

        // Re-opening from disk restores saved preferences.
        let reloaded = Updater::with_config(
            "0.1.0".into(),
            data,
            cache,
            PlatformTarget::WindowsX64,
            RELEASE_PUBLIC_KEY,
            None,
        );
        let snap = reloaded.state();
        assert_eq!(snap.prefs.channel, Channel::Nightly);
        assert!(!snap.prefs.auto_check);
        assert!(!snap.prefs.auto_install);
        assert_eq!(snap.prefs.dismissed_version.as_deref(), Some("0.2.0-nightly.1"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn serve_routes(
        listener: TcpListener,
        routes: Vec<(String, u16, Vec<u8>)>,
    ) -> std::thread::JoinHandle<()> {
        let expected = routes.len();
        std::thread::spawn(move || {
            for stream in listener.incoming().take(expected) {
                let mut stream = stream.unwrap();
                let mut req = [0u8; 4096];
                let n = stream.read(&mut req).unwrap_or(0);
                let head = String::from_utf8_lossy(&req[..n]);
                let path = head
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("")
                    .to_owned();
                if let Some((_, status, body)) = routes.iter().find(|(p, _, _)| *p == path) {
                    let header = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(body);
                } else {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                }
            }
        })
    }

    #[test]
    fn end_to_end_check_verify_download_install_and_tamper_rejection() {
        let (kp, pub_key) = test_keypair();
        let asset_name = "portico-desktop-linux-x64.deb";
        let payload = b"verified-portico-deb-package-contents-v0.2.0".to_vec();
        let manifest = serde_json::json!({
            "schema": 1,
            "files": [{
                "path": asset_name,
                "bytes": payload.len(),
                "sha256": sha256_hex(&payload),
            }]
        })
        .to_string()
        .into_bytes();
        let sig = kp.sign(&manifest).as_ref().to_vec();

        // 1. Happy path: signed release discovered, verified, downloaded, staged, and installed.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let release_json = serde_json::json!({
            "tag_name": "v0.2.0",
            "name": "Portico 0.2.0",
            "body": "Release notes",
            "html_url": "https://github.com/PorticoMediaServer/portico/releases/tag/v0.2.0",
            "published_at": "2026-12-23T00:00:00Z",
            "draft": false,
            "prerelease": false,
            "assets": [
                {"name": MANIFEST_ASSET_NAME, "browser_download_url": format!("{origin}/dl/manifest.json"), "size": manifest.len()},
                {"name": SIGNATURE_ASSET_NAME, "browser_download_url": format!("{origin}/dl/manifest.sig"), "size": sig.len()},
                {"name": asset_name, "browser_download_url": format!("{origin}/dl/{asset_name}"), "size": payload.len()}
            ]
        })
        .to_string()
        .into_bytes();

        let handle = serve_routes(
            listener,
            vec![
                (STABLE_RELEASES_PATH.to_owned(), 200, release_json),
                ("/dl/manifest.json".to_owned(), 200, manifest.clone()),
                ("/dl/manifest.sig".to_owned(), 200, sig.clone()),
                (format!("/dl/{asset_name}"), 200, payload.clone()),
            ],
        );

        let dir = temp_dir("e2e-ok");
        let updater = Updater::with_config(
            "0.1.0".into(),
            dir.join("data"),
            dir.join("cache"),
            PlatformTarget::LinuxX64(LinuxPackageFormat::Deb),
            pub_key,
            Some(origin),
        );
        let state = updater.check(Some(true)).unwrap();
        handle.join().unwrap();

        assert_eq!(state.phase, UpdatePhase::Ready);
        let avail = state.available.as_ref().unwrap();
        assert_eq!(avail.version, "0.2.0");
        assert_eq!(avail.asset_name, asset_name);
        let staged = PathBuf::from(state.verified_path.as_ref().unwrap());
        assert_eq!(std::fs::read(&staged).unwrap(), payload);

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let (installed_state, outcome) = updater.install().unwrap();
            assert_eq!(installed_state.phase, UpdatePhase::ManualRequired);
            assert_eq!(outcome, InstallOutcome::OpenPath(staged));
        }

        // 2. Corrupted download payload fails SHA-256 verification and leaves zero temp files behind.
        let mut bad_payload = payload.clone();
        bad_payload[0] ^= 0xff;
        let bad_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let bad_origin = format!("http://{}", bad_listener.local_addr().unwrap());
        let bad_release = serde_json::json!({
            "tag_name": "v0.2.0",
            "name": "Portico 0.2.0",
            "html_url": "https://github.com/PorticoMediaServer/portico/releases/tag/v0.2.0",
            "draft": false,
            "prerelease": false,
            "assets": [
                {"name": MANIFEST_ASSET_NAME, "browser_download_url": format!("{bad_origin}/dl/manifest.json"), "size": manifest.len()},
                {"name": SIGNATURE_ASSET_NAME, "browser_download_url": format!("{bad_origin}/dl/manifest.sig"), "size": sig.len()},
                {"name": asset_name, "browser_download_url": format!("{bad_origin}/dl/{asset_name}"), "size": bad_payload.len()}
            ]
        })
        .to_string()
        .into_bytes();
        let bad_srv = serve_routes(
            bad_listener,
            vec![
                (STABLE_RELEASES_PATH.to_owned(), 200, bad_release),
                ("/dl/manifest.json".to_owned(), 200, manifest.clone()),
                ("/dl/manifest.sig".to_owned(), 200, sig),
                (format!("/dl/{asset_name}"), 200, bad_payload),
            ],
        );

        let dir2 = temp_dir("e2e-bad-sha");
        let updater2 = Updater::with_config(
            "0.1.0".into(),
            dir2.join("data"),
            dir2.join("cache"),
            PlatformTarget::LinuxX64(LinuxPackageFormat::Deb),
            pub_key,
            Some(bad_origin),
        );
        let err = updater2.check(Some(true)).unwrap_err();
        bad_srv.join().unwrap();
        assert_eq!(err, "checksum_mismatch");
        assert_eq!(updater2.state().phase, UpdatePhase::Error);
        assert!(updater2.state().verified_path.is_none());
        let updates_dir = dir2.join("cache").join(UPDATES_CACHE_DIR);
        let leftovers: Vec<_> = std::fs::read_dir(&updates_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".part"))
            .collect();
        assert!(leftovers.is_empty(), "temp part file must be removed on checksum mismatch");

        // 3. Nightly channel discovers prerelease, rejects tampered signature before downloading asset.
        let nightly_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let nightly_origin = format!("http://{}", nightly_listener.local_addr().unwrap());
        let nightly_list = serde_json::json!([
            {
                "tag_name": "v0.2.0-nightly.3",
                "name": "Nightly 3",
                "html_url": "https://github.com/PorticoMediaServer/portico/releases/tag/v0.2.0-nightly.3",
                "draft": false,
                "prerelease": true,
                "assets": [
                    {"name": MANIFEST_ASSET_NAME, "browser_download_url": format!("{nightly_origin}/dl/manifest.json"), "size": manifest.len()},
                    {"name": SIGNATURE_ASSET_NAME, "browser_download_url": format!("{nightly_origin}/dl/manifest.sig"), "size": 64},
                    {"name": asset_name, "browser_download_url": format!("{nightly_origin}/dl/{asset_name}"), "size": payload.len()}
                ]
            }
        ])
        .to_string()
        .into_bytes();
        let nightly_srv = serve_routes(
            nightly_listener,
            vec![
                (NIGHTLY_RELEASES_PATH.to_owned(), 200, nightly_list),
                ("/dl/manifest.json".to_owned(), 200, manifest),
                ("/dl/manifest.sig".to_owned(), 200, vec![0x55u8; 64]),
            ],
        );

        let dir3 = temp_dir("e2e-nightly-bad-sig");
        let updater3 = Updater::with_config(
            "0.2.0-nightly.1".into(),
            dir3.join("data"),
            dir3.join("cache"),
            PlatformTarget::LinuxX64(LinuxPackageFormat::Deb),
            pub_key,
            Some(nightly_origin),
        );
        updater3
            .set_prefs(UpdatePrefsPatch {
                channel: Some(Channel::Nightly),
                ..Default::default()
            })
            .unwrap();
        let sig_err = updater3.check(Some(true)).unwrap_err();
        nightly_srv.join().unwrap();
        assert_eq!(sig_err, "invalid_signature");
        assert!(updater3.state().available.is_none());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
        let _ = std::fs::remove_dir_all(&dir3);
    }
}
