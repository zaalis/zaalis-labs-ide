//! The provider-neutral zaalis agent runtime.
//!
//! A classic chat and a team both execute an [`AgentTree`]. Every model turn,
//! tool invocation, permission prompt and budget pause is emitted as a typed
//! protocol event, and the same loop serves all eight providers.

mod context;
mod catalog;
mod summary;
mod prompt_history;
mod clarify;
mod agent_control;
mod control;
mod event_bus;
pub mod guardian;
mod inbox;
mod interaction;
mod nudges;
mod prompt;
mod progress;
mod runner;
mod session;
mod integrate;
mod spawn;
mod swarm;
mod telemetry;
mod tool_images;
mod envelope;

pub use event_bus::EventBus;
pub use guardian::ModelReviewer;
pub use interaction::{BudgetAnswer, InteractionHub, PlanAnswer};
pub use session::{AgentSession, AgentSessionSnapshot, SessionConfig, SessionRunMode};
pub use swarm::{gc_orphan_worktrees, SwarmConfig, SwarmHandle};

#[cfg(test)]
mod tests;
