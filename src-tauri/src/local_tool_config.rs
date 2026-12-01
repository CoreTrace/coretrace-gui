use serde_json::Value;
use std::{io::Read, path::Path};

pub(crate) struct LocalToolSelection<'a> {
    pub static_analysis: bool,
    pub dynamic_analysis: bool,
    pub names: Vec<&'a str>,
}

pub(crate) fn read_config(path: &Path) -> Result<Value, String> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(1024 * 1024 + 1).read_to_end(&mut bytes))
        .map_err(|error| format!("Configuration des outils : {error}"))?;
    if bytes.len() > 1024 * 1024 {
        return Err("La configuration des outils dépasse 1 Mio.".into());
    }
    serde_json::from_slice(&bytes).map_err(|error| format!("Configuration des outils : {error}"))
}

fn enabled(analysis: &Value, canonical: &str, alias: &str) -> Result<bool, String> {
    let value = analysis.get(canonical).or_else(|| analysis.get(alias));
    match value {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(Value::String(value)) => match value.to_ascii_lowercase().as_str() {
            "true" | "on" | "1" | "yes" => Ok(true),
            "false" | "off" | "0" | "no" => Ok(false),
            _ => Err(format!(
                "Configuration locale invalide : analysis.{canonical}."
            )),
        },
        _ => Err(format!(
            "Configuration locale invalide : analysis.{canonical}."
        )),
    }
}

/// Mirrors the launch's --static fallback and ctrace's ToolConfig.cpp precedence.
pub(crate) fn selected_tools(config: Option<&Value>) -> Result<LocalToolSelection<'_>, String> {
    let Some(config) = config else {
        return Ok(LocalToolSelection {
            static_analysis: true,
            dynamic_analysis: false,
            names: vec![],
        });
    };
    let analysis = &config["analysis"];
    if !config.is_object() || (!analysis.is_object() && !analysis.is_null()) {
        return Err("Configuration locale invalide.".into());
    }
    let explicit = analysis
        .get("invoke")
        .filter(|value| !value.is_null())
        .or_else(|| config.get("invoke"));
    let invalid = || "Configuration locale invalide : invoke.".to_string();
    let mut names = Vec::new();
    match explicit {
        None | Some(Value::Null) => {}
        Some(Value::String(name)) => names.push(name.as_str()),
        Some(Value::Array(items)) => {
            for item in items {
                let item = item.as_str().ok_or_else(invalid)?;
                if !names.contains(&item) {
                    names.push(item);
                }
            }
        }
        _ => return Err(invalid()),
    }
    Ok(LocalToolSelection {
        static_analysis: enabled(analysis, "static", "static_analysis")?,
        dynamic_analysis: enabled(analysis, "dynamic", "dynamic_analysis")?,
        names,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn uses_ctrace_section_precedence_and_legacy_aliases() {
        let selection = selected_tools(None).unwrap();
        assert!(selection.static_analysis);
        assert!(!selection.dynamic_analysis);
        let config = json!({"invoke": "ctrace_stack_analyzer", "analysis": {
            "static_analysis": "yes", "dynamic": "on", "invoke": ["cppcheck", "cppcheck"]
        }});
        let selection = selected_tools(Some(&config)).unwrap();
        assert!(selection.static_analysis && selection.dynamic_analysis);
        assert_eq!(selection.names, ["cppcheck"]);
        let legacy = json!({"invoke": "ctrace_stack_analyzer", "analysis": {"invoke": null}});
        assert_eq!(
            selected_tools(Some(&legacy)).unwrap().names,
            ["ctrace_stack_analyzer"]
        );
        let invalid = json!({"analysis":{"invoke":[3]}});
        assert!(selected_tools(Some(&invalid)).is_err());
    }
}
