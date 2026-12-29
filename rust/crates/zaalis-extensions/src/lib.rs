//! Zaalis-native extension surfaces. MCP calls are tools, Skills are bounded
//! workspace/user documents, and Hooks compile to ordinary guarded `run`
//! invocations. No extension bypasses `ToolRuntime` permissions.

mod browser;
mod computer;
mod hooks;
mod mcp;
mod skills;
mod web;
mod workspace;
mod vm;
mod image;
mod laboratory;
mod lsp;
mod mac_build;

pub use hooks::{HookAction, HookEvent, HookInvocation, HookRegistry};
pub use mcp::{McpRegistry, McpServer, McpTransport};
pub use skills::{Skill, SkillRegistry};

use std::sync::Arc;
use zaalis_core::Result;
use zaalis_tools::ToolRuntime;

#[derive(Debug, Clone)]
pub struct ExtensionRuntime {
    pub mcp: Arc<McpRegistry>,
    pub skills: Arc<SkillRegistry>,
    pub hooks: Arc<HookRegistry>,
    user_root: Option<std::path::PathBuf>,
}

impl ExtensionRuntime {
    pub fn load(
        workspace: &zaalis_fs::Workspace,
        user_root: Option<&std::path::Path>,
    ) -> Result<Self> {
        Ok(Self {
            mcp: Arc::new(McpRegistry::load(workspace, user_root)?),
            skills: Arc::new(SkillRegistry::load(workspace, user_root)?),
            hooks: Arc::new(HookRegistry::load(workspace, user_root)?),
            user_root: user_root.map(std::path::Path::to_path_buf),
        })
    }

    pub fn register_tools(&self, runtime: &ToolRuntime) -> Result<()> {
        if let Some(tool) = vm::VmTool::from_env()? { runtime.register(tool)?; }
        if let Some(tool) = mac_build::MacBuildTool::from_env()? { runtime.register(tool)?; }
        if let Some(tool) = laboratory::LabTool::from_env()? { runtime.register(tool)?; }
        if let Some(tool) = workspace::WorkspaceTool::from_env()? {
            runtime.register(tool)?;
        }
        runtime.register(mcp::McpTool::new(Arc::clone(&self.mcp)))?;
        runtime.register(mcp::McpContextTool::new(Arc::clone(&self.mcp)))?;
        runtime.register(skills::SkillTool::new(Arc::clone(&self.skills)))?;
        if let Some(tool) = browser::BrowserTool::from_env()? {
            runtime.register(tool)?;
        }
        if let Some(tool) = computer::ComputerTool::from_env()? {
            runtime.register(tool)?;
        }
        if let Some(tool) = image::ImageTool::from_env()? { runtime.register(tool)?; }
        runtime.register(lsp::LspTool::new(self.user_root.as_deref()))?;
        web::register_web_tools(runtime)?;
        Ok(())
    }
}
