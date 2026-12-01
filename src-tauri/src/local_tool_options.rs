use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{io::Read, path::Path, time::Duration};
use tokio::process::Command;

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalToolOverrides {
    pub stack_limit: Option<u64>,
    pub smt_timeout_ms: Option<u32>,
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalToolCapabilities {
    version: Option<String>,
    stack_limit: bool,
    smt_timeout_ms: bool,
}

impl LocalToolOverrides {
    pub(crate) fn apply(&self, command: &mut Command) {
        if let Some(value) = self.stack_limit {
            command.arg("--stack-limit").arg(value.to_string());
        }
        if let Some(value) = self.smt_timeout_ms {
            command.arg("--smt-timeout-ms").arg(value.to_string());
        }
    }

    pub(crate) async fn validate(
        self,
        executable: &Path,
        config: Option<&Path>,
    ) -> Result<Self, String> {
        if self.stack_limit.is_none() && self.smt_timeout_ms.is_none() {
            return Ok(self);
        }
        if self
            .stack_limit
            .is_some_and(|value| !(1..=9_007_199_254_740_991).contains(&value))
            || self.smt_timeout_ms == Some(0)
        {
            return Err(
                "Les paramètres locaux doivent être des entiers strictement positifs.".into(),
            );
        }
        let capabilities = capabilities(executable, config).await;
        if (self.stack_limit.is_some() && !capabilities.stack_limit)
            || (self.smt_timeout_ms.is_some() && !capabilities.smt_timeout_ms)
        {
            return Err(
                "L’analyseur ou sa configuration locale ne prend plus en charge ces paramètres."
                    .into(),
            );
        }
        Ok(self)
    }
}

async fn probe(executable: &Path, flag: &str) -> Option<String> {
    let mut command = Command::new(executable);
    command.arg(flag).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let response = tokio::time::timeout(Duration::from_secs(3), command.output())
        .await
        .ok()?
        .ok()?;
    response
        .status
        .success()
        .then(|| String::from_utf8_lossy(&response.stdout).into_owned())
}

fn config_stack(config: Option<&Path>) -> Option<bool> {
    let Some(path) = config else {
        // The existing no-config launch invokes ctrace --static, including stack.
        return Some(true);
    };
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 1024 * 1024 {
        return None;
    }
    let raw: Value = serde_json::from_slice(&bytes).ok()?;
    let invokes_stack = |value: &Value| {
        value.as_str().is_some_and(|name| {
            name.split(',')
                .any(|name| name.trim() == "ctrace_stack_analyzer")
        })
    };
    let tools = raw
        .pointer("/analysis/invoke")
        .or_else(|| raw.get("invoke"));
    let stack = raw.pointer("/analysis/static").and_then(Value::as_bool) == Some(true)
        || tools.is_some_and(|tools| {
            invokes_stack(tools)
                || tools
                    .as_array()
                    .is_some_and(|array| array.iter().any(invokes_stack))
        });
    if !stack {
        return None;
    }
    let smt = raw
        .get("stack_analyzer")
        .or_else(|| raw.get("stack-analyzer"))
        .or_else(|| raw.pointer("/tools/ctrace_stack_analyzer"))
        .or_else(|| raw.pointer("/tools/stack_analyzer"))
        .and_then(|section| section.get("smt"));
    Some(
        !matches!(smt.and_then(Value::as_str), Some("off"))
            && smt.and_then(Value::as_bool) != Some(false),
    )
}

pub(crate) async fn capabilities(
    executable: &Path,
    config: Option<&Path>,
) -> LocalToolCapabilities {
    let (version, help) = tokio::join!(probe(executable, "--version"), probe(executable, "--help"));
    let version = version
        .as_deref()
        .and_then(|text| text.trim().strip_prefix("ctrace "))
        .filter(|text| !text.is_empty() && !text.contains(char::is_whitespace))
        .map(str::to_owned);
    let flags = help.as_deref().unwrap_or_default();
    let has = |flag| flags.split_whitespace().any(|text| text == flag);
    let stack = config_stack(config).filter(|_| version.is_some());
    LocalToolCapabilities {
        version,
        stack_limit: stack.is_some() && has("--stack-limit"),
        smt_timeout_ms: stack == Some(true) && has("--smt-timeout-ms"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_override_flags_never_replace_the_base_config() {
        let options: LocalToolOverrides = serde_json::from_value(serde_json::json!({
            "stackLimit": 65536,
            "smtTimeoutMs": 100
        }))
        .unwrap();
        let mut command = Command::new("ctrace");
        command.args(["--config", "installed/tool-config.json"]);
        options.apply(&mut command);
        assert_eq!(
            command.as_std().get_args().collect::<Vec<_>>(),
            [
                "--config",
                "installed/tool-config.json",
                "--stack-limit",
                "65536",
                "--smt-timeout-ms",
                "100"
            ]
        );
        assert!(
            serde_json::from_value::<LocalToolOverrides>(serde_json::json!({
                "extraArgs": ["--input", "path"]
            }))
            .is_err()
        );
    }

    #[test]
    fn only_a_selected_local_stack_analyzer_offers_its_controls() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, br#"{"analysis":{"invoke":["cppcheck"]}}"#).unwrap();
        assert_eq!(config_stack(Some(&path)), None);
        std::fs::write(
            &path,
            br#"{"analysis":{"invoke":["ctrace_stack_analyzer"]},"stack_analyzer":{"smt":"off"}}"#,
        )
        .unwrap();
        assert_eq!(config_stack(Some(&path)), Some(false));
        std::fs::write(
            &path,
            br#"{"analysis":{"invoke":["ctrace_stack_analyzer"]},"stack_analyzer":{"smt":"on"}}"#,
        )
        .unwrap();
        assert_eq!(config_stack(Some(&path)), Some(true));
    }
}
