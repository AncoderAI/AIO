//! Windows supervision for host-created, suspended plugin processes.
//! Use one [`PluginJob`] per instance and [`ProjectScope::resume`] to start it
//! under the project's AppContainer grant.
#![cfg(windows)]

mod plugin_job;
mod plugin_scope;

pub use plugin_job::{Outcome, PluginJob, PluginJobRevoker};
pub use plugin_scope::{parse_container_sid, AppContainerGrant, ProjectScope, Registration};
