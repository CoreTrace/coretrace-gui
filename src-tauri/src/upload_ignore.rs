use globset::{Glob, GlobBuilder, GlobSet, GlobSetBuilder};
use std::path::Path;

#[derive(Default)]
pub(crate) struct UploadIgnore {
    paths: GlobSet,
    directories: GlobSet,
}

fn glob(pattern: &str) -> Result<Glob, globset::Error> {
    GlobBuilder::new(pattern)
        .literal_separator(true)
        .backslash_escape(false)
        .case_insensitive(cfg!(windows))
        .build()
}

impl UploadIgnore {
    pub(crate) fn parse(text: &str) -> Result<Self, String> {
        let mut paths = GlobSetBuilder::new();
        let mut directories = GlobSetBuilder::new();
        for (index, line) in text.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let normalized = line.replace('\\', "/");
            let pattern = normalized.strip_prefix("./").unwrap_or(&normalized);
            let error = || format!("Invalid cloud upload ignore rule on line {}.", index + 1);
            let path = pattern.strip_suffix('/').unwrap_or(pattern);
            if path.contains([':', '\0'])
                || path.split('/').any(|part| matches!(part, "" | "." | ".."))
            {
                return Err(error());
            }
            if pattern.ends_with('/') {
                directories.add(glob(path).map_err(|_| error())?);
            } else {
                paths.add(glob(path).map_err(|_| error())?);
                // A trailing globstar covers descendants. Match the directory
                // itself as well so those descendants are never visited.
                if let Some(directory) = path.strip_suffix("/**") {
                    directories.add(glob(directory).map_err(|_| error())?);
                }
            }
        }
        let build_error = |_| "Cannot compile cloud upload ignore rules.".to_string();
        Ok(Self {
            paths: paths.build().map_err(build_error)?,
            directories: directories.build().map_err(build_error)?,
        })
    }

    pub(crate) fn matches(&self, relative: &Path, is_directory: bool) -> bool {
        self.paths.is_match(relative) || is_directory && self.directories.is_match(relative)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_relative_patterns_and_reports_the_source_line() {
        for pattern in [
            "/var/tmp",
            r"C:\src",
            r"\\home\src",
            "src/../file",
            "./",
            "src/[abc",
        ] {
            assert_eq!(
                UploadIgnore::parse(&format!("good/\n\n{pattern}")).err(),
                Some("Invalid cloud upload ignore rule on line 3.".to_string()),
            );
        }
    }

    #[test]
    fn matches_root_relative_paths_and_prunes_matching_directories() {
        let ignore = UploadIgnore::parse("docs/file.txt\ngenerated/\nassets/**\n**/*.png").unwrap();
        for (path, directory) in [
            ("docs/file.txt", false),
            ("generated", true),
            ("assets", true),
            ("icon.png", false),
            ("src/nested/icon.png", false),
        ] {
            assert!(ignore.matches(Path::new(path), directory), "{path}");
        }
        for (path, directory) in [
            ("generated", false),
            ("assets", false),
            ("docs/file.txt.backup", false),
            ("src/docs/file.txt", false),
            ("src/generated", true),
        ] {
            assert!(!ignore.matches(Path::new(path), directory), "{path}");
        }
    }
}
