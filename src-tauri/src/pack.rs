use crate::diagnostics::{relative_path, Revisions};
use crate::upload_ignore::UploadIgnore;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

const MAX_ARCHIVE_BYTES: u64 = 100 * 1024 * 1024;
const MAX_SOURCE_BYTES: u64 = 512 * 1024 * 1024;
const ARCHIVE_LIMIT: &str = "Cloud folder upload exceeds the size limit.";

fn excluded_file(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.starts_with('.')
        || matches!(
            name.as_str(),
            "id_rsa" | "id_ed25519" | "id_ecdsa" | "credentials.json" | "secrets.json"
        )
        || [".key", ".pem", ".p12", ".pfx"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

/// What packing produced. The platform is told the digest and the size before
/// the bytes are sent, so both must describe exactly the file on disk.
pub struct Packed {
    pub path: PathBuf,
    pub sha256: String,
    pub size: u64,
    pub files: usize,
    pub revisions: Revisions,
}

/// Directories an analysis never reads. Sending them costs upload time and CTU
/// for nothing, and node_modules alone routinely dwarfs the sources.
pub fn excluded(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | "build"
            | "dist"
            | ".next"
            | ".venv"
            | "__pycache__"
            | ".idea"
            | ".vscode"
    )
}

/// Counts and hashes every byte on its way to the file, so the digest and the
/// size come out of the same pass that writes the archive.
struct HashingWriter<W: Write> {
    inner: W,
    hasher: Sha256,
    written: u64,
}

impl<W: Write> Write for HashingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.written.saturating_add(buf.len() as u64) > MAX_ARCHIVE_BYTES {
            return Err(std::io::Error::other(ARCHIVE_LIMIT));
        }
        let n = self.inner.write(buf)?;
        self.hasher.update(&buf[..n]);
        self.written += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// Writes the workspace to `into` as tar wrapped in zstd, which is the only
/// shape the platform's extractor reads.
///
/// The walk is iterative rather than recursive: a deep tree is a property of
/// the user's project, not something to trust the call stack with.
pub fn pack(
    root: &Path,
    into: &Path,
    cancel: &AtomicBool,
    ignore: &UploadIgnore,
    progress: &dyn Fn(usize, u64),
) -> Result<Packed, String> {
    let file = std::fs::File::create(into).map_err(|e| format!("Cannot write the archive: {e}"))?;
    let writer = HashingWriter {
        inner: file,
        hasher: Sha256::new(),
        written: 0,
    };
    let encoder = zstd::Encoder::new(writer, 3).map_err(|e| e.to_string())?;
    let mut builder = tar::Builder::new(encoder);
    builder.follow_symlinks(false);
    let mut files = 0usize;
    let mut bytes = 0u64;
    let mut revisions = Revisions::new();
    let mut folders = vec![root.to_path_buf()];

    let outcome = (|| -> Result<(), String> {
        while let Some(folder) = folders.pop() {
            let entries = match std::fs::read_dir(&folder) {
                Ok(entries) => entries,
                // An unreadable folder is not a reason to abandon the archive.
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                if cancel.load(Ordering::Relaxed) {
                    return Err("Cancelled".into());
                }
                let path = entry.path();
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                // Symbolic links are not followed: a link out of the workspace
                // would send files the user never opened.
                if kind.is_symlink() {
                    continue;
                }
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.starts_with('.') {
                    continue;
                }
                let Ok(relative) = path.strip_prefix(root) else {
                    continue;
                };
                if ignore.matches(relative, kind.is_dir()) {
                    continue;
                }
                if kind.is_dir() {
                    if !excluded(&name) {
                        folders.push(path);
                    }
                    continue;
                }
                if !kind.is_file() || excluded_file(&name) {
                    continue;
                }
                let added = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                if bytes.saturating_add(added) > MAX_SOURCE_BYTES {
                    return Err(ARCHIVE_LIMIT.into());
                }
                let result = if added <= crate::workspace::MAX_FILE {
                    append_verified(&mut builder, &path, relative).map(|(size, revision)| {
                        if let Some(name) = relative_path(root, &path) {
                            revisions.insert(name, revision);
                        }
                        size
                    })
                } else {
                    builder
                        .append_path_with_name(&path, relative)
                        .map(|()| added)
                };
                let added =
                    result.map_err(|e| format!("Cannot add {}: {e}", relative.display()))?;
                if bytes.saturating_add(added) > MAX_SOURCE_BYTES {
                    return Err(ARCHIVE_LIMIT.into());
                }
                files += 1;
                bytes += added;
                // Reporting every file would be noise on a large tree; every
                // twentieth is often enough for the count to look alive.
                if files.is_multiple_of(20) {
                    progress(files, bytes);
                }
            }
        }
        Ok(())
    })();

    if let Err(reason) = outcome {
        drop(builder);
        let _ = std::fs::remove_file(into);
        return Err(reason);
    }

    let encoder = builder.into_inner().map_err(|e| e.to_string())?;
    let writer = encoder.finish().map_err(|e| e.to_string())?;
    let HashingWriter {
        inner,
        hasher,
        written,
    } = writer;
    drop(inner);
    Ok(Packed {
        path: into.to_path_buf(),
        sha256: hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
        size: written,
        files,
        revisions,
    })
}

fn append_verified(
    builder: &mut tar::Builder<impl Write>,
    path: &Path,
    relative: &Path,
) -> std::io::Result<(u64, String)> {
    let file = std::fs::File::open(path)?;
    if !std::fs::symlink_metadata(path)?.is_file() {
        return Err(std::io::Error::other(
            "File changed while preparing the upload",
        ));
    }
    let metadata = file.metadata()?;
    let mut bytes = Vec::new();
    file.take(crate::workspace::MAX_FILE + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > crate::workspace::MAX_FILE {
        return Err(std::io::Error::other(
            "File grew while preparing the upload",
        ));
    }
    let mut header = tar::Header::new_gnu();
    header.set_metadata(&metadata);
    header.set_size(bytes.len() as u64);
    builder.append_data(&mut header, relative, bytes.as_slice())?;
    Ok((bytes.len() as u64, format!("{:x}", Sha256::digest(&bytes))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry_names(archive: &Path) -> Vec<String> {
        let file = std::fs::File::open(archive).unwrap();
        let decoder = zstd::Decoder::new(file).unwrap();
        let mut tar = tar::Archive::new(decoder);
        tar.entries()
            .unwrap()
            .map(|e| e.unwrap().path().unwrap().display().to_string())
            .collect()
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    #[test]
    fn packs_the_tree_and_skips_what_an_analysis_never_reads() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("work");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/main.c"), b"int main(void) { return 0; }").unwrap();
        std::fs::create_dir_all(root.join("node_modules/x")).unwrap();
        std::fs::write(root.join("node_modules/x/huge.js"), b"noise").unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/config"), b"noise").unwrap();

        std::fs::write(root.join(".env"), b"fixture").unwrap();
        std::fs::write(root.join("credentials.json"), b"fixture").unwrap();
        let out = dir.path().join("archive.tar.zst");
        let packed = pack(
            &root,
            &out,
            &AtomicBool::new(false),
            &UploadIgnore::default(),
            &|_, _| {},
        )
        .unwrap();

        assert_eq!(
            packed.files, 1,
            "only the source file belongs in the archive"
        );
        assert_eq!(packed.size, std::fs::metadata(&out).unwrap().len());
        assert_eq!(packed.sha256.len(), 64);
        assert_eq!(
            packed.revisions.get("src/main.c"),
            Some(&sha256_hex(b"int main(void) { return 0; }"))
        );

        let names = entry_names(&out);
        assert!(
            names.iter().any(|n| n.ends_with("main.c")),
            "names = {names:?}"
        );
        assert!(!names.iter().any(|n| n.contains("node_modules")));
        assert!(!names.iter().any(|n| n.contains(".git")));
    }

    #[test]
    fn skips_upload_rules_before_packing_or_counting_the_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        let icons = root.join("tohru-launcher/mods/mysticmod/hoyomap/icons");
        let ignored_folder = root.join("generated/nested");
        let cache = root.join("src/cache");
        for folder in [&icons, &ignored_folder, &cache] {
            std::fs::create_dir_all(folder).unwrap();
        }
        std::fs::write(root.join("src/main.c"), b"int a;").unwrap();
        std::fs::write(root.join("src/credentials.json"), b"fixture").unwrap();
        std::fs::write(icons.join("802.png"), b"another icon").unwrap();
        std::fs::write(cache.join("obsolete.tmp"), b"fixture").unwrap();
        let ignored_file = std::fs::File::create(icons.join("801.png")).unwrap();
        let ignored_child = std::fs::File::create(ignored_folder.join("binary.dat")).unwrap();
        #[cfg(unix)]
        for file in [&ignored_file, &ignored_child] {
            file.set_len(MAX_SOURCE_BYTES + 1).unwrap();
        }
        drop((ignored_file, ignored_child));
        let ignore = UploadIgnore::parse(
            r"tohru-launcher\mods\mysticmod\hoyomap\icons\801.png
generated/
**/*.tmp",
        )
        .unwrap();
        let out = dir.path().join("archive.tar.zst");
        let packed = pack(&root, &out, &AtomicBool::new(false), &ignore, &|_, _| {}).unwrap();

        assert_eq!(packed.files, 2);
        let mut names = entry_names(&out);
        names.sort();
        assert_eq!(
            names,
            [
                "src/main.c",
                "tohru-launcher/mods/mysticmod/hoyomap/icons/802.png"
            ]
        );
    }

    #[test]
    fn the_digest_matches_the_bytes_the_platform_will_receive() {
        // /uploads is told the hash and size before the bytes are sent; if they
        // disagree the upload is rejected after the whole archive has travelled.
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("work");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.c"), b"int a;").unwrap();

        let out = dir.path().join("archive.tar.zst");
        let packed = pack(
            &root,
            &out,
            &AtomicBool::new(false),
            &UploadIgnore::default(),
            &|_, _| {},
        )
        .unwrap();

        let bytes = std::fs::read(&out).unwrap();
        assert_eq!(packed.sha256, sha256_hex(&bytes));
        assert_eq!(packed.size, bytes.len() as u64);
    }

    #[test]
    fn cancelling_stops_the_walk_and_leaves_no_archive() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("work");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.c"), b"int a;").unwrap();

        let out = dir.path().join("archive.tar.zst");
        assert!(pack(
            &root,
            &out,
            &AtomicBool::new(true),
            &UploadIgnore::default(),
            &|_, _| {}
        )
        .is_err());
        assert!(
            !out.exists(),
            "a cancelled pack must not leave a partial archive"
        );
    }
}
