use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;
use zaalis_core::{AccessKind, Result, ZaalisError};
use zaalis_guard::AccessRequest;
use zaalis_tools::{Tool, ToolContext, ToolDefinition, ToolResult};

const MAX_SKILLS: usize = 128;
const MAX_SKILL_BYTES: u64 = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Skill {
    pub name: String,
    pub description: String,
    pub source: PathBuf,
    pub instructions: String,
}

#[derive(Debug, Default)]
pub struct SkillRegistry {
    skills: BTreeMap<String, Skill>,
}

const BUILTIN_SKILLS: [&str; 2] = ["revers", "pentest"];

impl SkillRegistry {
    pub fn load(workspace: &zaalis_fs::Workspace, user_root: Option<&Path>) -> Result<Self> {
        let mut registry = Self::default();
        // Skills installed for other agents (Claude Code, Codex) are offered
        // too, with the lowest precedence; a broken one there is skipped.
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            let home = PathBuf::from(home);
            for dir in [".agents", ".codex", ".claude"] {
                registry.load_root(&home.join(dir).join("skills"), true);
            }
        }
        if let Some(root) = user_root {
            registry.load_root(&root.join("skills"), false);
        }
        // Built-in workflows cannot be shadowed by an untrusted project file.
        let builtins: Vec<(String, Skill)> = BUILTIN_SKILLS.iter()
            .filter_map(|name| registry.skills.get(*name).cloned().map(|skill| ((*name).to_owned(), skill)))
            .collect();
        for dir in [".agents", ".claude"] {
            registry.load_root(&workspace.root().join(dir).join("skills"), false);
        }
        let project = workspace.root().join(".zaalis").join("skills");
        registry.load_root(&project, false);
        for (name, skill) in builtins { registry.skills.insert(name, skill); }
        if let Some(root) = user_root {
            let file = root.join("disabled-skills.json");
            if file.exists() {
                if fs::symlink_metadata(&file)?.file_type().is_symlink() || fs::metadata(&file)?.len() > MAX_SKILL_BYTES {
                    return Err(ZaalisError::invalid("configuration de Skills invalide"));
                }
                let disabled: BTreeSet<String> = serde_json::from_str(&fs::read_to_string(file)?)?;
                registry.skills.retain(|name, _| !disabled.contains(name));
            }
        }
        Ok(registry)
    }

    /// Reads the Skills of one folder, `MAX_SKILLS` at most. Whatever cannot be
    /// used there (unreadable, too large, badly named, a link leading out) is
    /// left out: one bad file, possibly from a cloned project, never prevents
    /// the session from starting. The settings page says which and why.
    fn load_root(&mut self, root: &Path, links: bool) {
        let linked = |path: &Path| {
            fs::symlink_metadata(path).map_or(true, |meta| meta.file_type().is_symlink())
        };
        // Only the two folders a project could have replaced by a link: what is
        // above them is where the user put the project.
        // The user's own home folder may well be made of links (`links`).
        if !links && (linked(root) || root.parent().is_some_and(linked)) {
            return;
        }
        let Ok(root) = dunce::canonicalize(root) else {
            return;
        };
        let Ok(entries) = fs::read_dir(&root) else {
            return;
        };
        let mut found = 0;
        for entry in entries.flatten() {
            if found >= MAX_SKILLS {
                break;
            }
            let folder = entry.file_name().to_string_lossy().into_owned();
            // An installation under way, or cut short.
            if folder.contains(".part-") || folder.contains(".old-") {
                continue;
            }
            let file = entry.path().join("SKILL.md");
            let usable = entry.file_type().is_ok_and(|kind| kind.is_dir())
                && fs::symlink_metadata(&file)
                    .is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_SKILL_BYTES);
            if !usable {
                continue;
            }
            let Ok(text) = fs::read_to_string(&file) else {
                continue;
            };
            let instructions = text
                .trim_start_matches('\u{feff}')
                .replace("\r\n", "\n")
                .replace('\r', "\n");
            let (name, description) = metadata(&instructions, &folder);
            if !valid_name(&name) {
                continue;
            }
            found += 1;
            self.skills.insert(
                name.clone(),
                Skill {
                    name,
                    description,
                    source: file,
                    instructions,
                },
            );
        }
    }

    pub fn list(&self) -> Vec<&Skill> {
        self.skills.values().collect()
    }
    pub fn get(&self, name: &str) -> Option<&Skill> {
        self.skills.get(name)
    }
    pub fn prompt_catalog(&self) -> String {
        if self.skills.is_empty() {
            return String::new();
        }
        let rows = self
            .skills
            .values()
            .map(|skill| format!("- {}: {}", skill.name, skill.description))
            .collect::<Vec<_>>()
            .join("\n");
        format!("\n\nSKILLS DISPONIBLES (appelle l'outil skill avant d'en suivre une) :\n{rows}")
    }
}

fn metadata(content: &str, fallback: &str) -> (String, String) {
    let mut name = fallback.to_owned();
    let mut description = String::new();
    if let Some(front) = content
        .strip_prefix("---\n")
        .and_then(|rest| rest.split_once("\n---").map(|pair| pair.0))
    {
        let lines: Vec<&str> = front.lines().collect();
        for (index, line) in lines.iter().enumerate() {
            if let Some(value) = line.strip_prefix("name:") {
                name = value.trim().trim_matches(&['"', '\''][..]).to_owned();
            }
            if let Some(value) = line.strip_prefix("description:") {
                let value = value.trim();
                // YAML block (`description: >`): the indented lines that follow.
                description = if value.is_empty() || matches!(value, ">" | "|" | ">-" | "|-" | ">+" | "|+") {
                    lines[index + 1..]
                        .iter()
                        .take_while(|next| next.starts_with(' ') || next.starts_with('\t'))
                        .map(|next| next.trim())
                        .collect::<Vec<_>>()
                        .join(" ")
                } else {
                    value.trim_matches(&['"', '\''][..]).to_owned()
                };
            }
        }
    }
    if description.is_empty() {
        description = content
            .lines()
            .find_map(|line| line.strip_prefix("# "))
            .unwrap_or("Instructions locales")
            .trim()
            .to_owned();
    }
    (name, description.chars().take(240).collect())
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 80
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && !name.contains("..")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

#[derive(Debug)]
pub struct SkillTool {
    registry: Arc<SkillRegistry>,
}
impl SkillTool {
    pub fn new(registry: Arc<SkillRegistry>) -> Self {
        Self { registry }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    name: String,
}

#[async_trait]
impl Tool for SkillTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "skill".into(),
            description: "Charger les instructions d'une Skill Zaalis explicitement configurée."
                .into(),
            input_schema: json!({"type":"object","properties":{"name":{"type":"string"}},"required":["name"],"additionalProperties":false}),
        }
    }
    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let input: Input = serde_json::from_value(input.clone())?;
        Ok(
            AccessRequest::new(context.agent_id.clone(), "skill", AccessKind::Read)
                .with_target(format!("skill:{}", input.name)),
        )
    }
    async fn execute(
        &self,
        input: Value,
        _context: ToolContext,
        cancel: CancellationToken,
    ) -> Result<ToolResult> {
        if cancel.is_cancelled() {
            return Err(ZaalisError::cancelled());
        }
        let input: Input = serde_json::from_value(input)?;
        let skill = self
            .registry
            .get(&input.name)
            .ok_or_else(|| ZaalisError::not_found("Skill introuvable"))?;
        Ok(ToolResult {
            summary: format!("Skill {} chargée", skill.name),
            value: json!({
                "name": skill.name,
                "description": skill.description,
                "directory": skill.source.parent().map(|dir| dir.to_string_lossy().to_string()),
                "note": "Les chemins relatifs de ces instructions (scripts/, references/…) partent de « directory ».",
                "instructions": skill.instructions
            }),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn windows_metadata_disabled_skills_and_project_precedence() {
        let dir = TempDir::new().unwrap();
        let project = dir.path().join("project");
        let user = dir.path().join("user");
        for (base, content) in [(&project.join(".zaalis"), "project"), (&user, "user")] {
            let root = base.join("skills/review");
            fs::create_dir_all(&root).unwrap();
            fs::write(root.join("SKILL.md"), format!("---\r\nname: 'review'\r\ndescription: {content}\r\n---\r\n# Instructions")).unwrap();
        }
        let workspace = zaalis_fs::Workspace::open(&project).unwrap();
        let registry = SkillRegistry::load(&workspace, Some(&user)).unwrap();
        assert_eq!(registry.get("review").unwrap().description, "project");
        fs::write(user.join("disabled-skills.json"), "[\"review\"]").unwrap();
        assert!(SkillRegistry::load(&workspace, Some(&user)).unwrap().get("review").is_none());
        assert!(!valid_name(".."));
        assert!(!valid_name("../outside"));
    }

    #[test]
    fn a_bad_skill_or_too_many_never_prevent_the_session() {
        let dir = TempDir::new().unwrap();
        let skills = dir.path().join(".zaalis/skills");
        let write = |folder: &str, content: &[u8]| {
            fs::create_dir_all(skills.join(folder)).unwrap();
            fs::write(skills.join(folder).join("SKILL.md"), content).unwrap();
        };
        write("spaced", b"---\nname: My Skill !\n---\n# x");
        write("binary", &[0xff, 0xfe, 0x00]);
        write("huge", &vec![b'x'; MAX_SKILL_BYTES as usize + 1]);
        write("good.part-1-2", b"---\nname: unfinished\n---\n# x");
        write("good", b"---\nname: good\ndescription: ok\n---\n# x");
        for index in 0..MAX_SKILLS + 5 {
            let foreign = dir.path().join(format!(".claude/skills/s{index}"));
            fs::create_dir_all(&foreign).unwrap();
            fs::write(foreign.join("SKILL.md"), format!("---\nname: s{index}\n---\n")).unwrap();
        }
        let workspace = zaalis_fs::Workspace::open(dir.path()).unwrap();
        let registry = SkillRegistry::load(&workspace, None).unwrap();
        assert!(registry.get("good").is_some());
        assert!(registry.get("unfinished").is_none() && registry.get("My Skill !").is_none());
    }

    #[test]
    fn project_and_user_skills_load_without_following_symlinks() {
        let dir = TempDir::new().unwrap();
        let project = dir.path().join("project");
        let skill = project.join(".zaalis/skills/review");
        fs::create_dir_all(&skill).unwrap();
        fs::write(
            skill.join("SKILL.md"),
            "---\nname: review\ndescription: Review code\n---\n# Steps\nRead first.",
        )
        .unwrap();
        let registry =
            SkillRegistry::load(&zaalis_fs::Workspace::open(&project).unwrap(), None).unwrap();
        assert_eq!(registry.get("review").unwrap().description, "Review code");
        assert!(registry.prompt_catalog().contains("review"));
    }
}
