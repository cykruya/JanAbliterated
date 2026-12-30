/// The version this binary reports: the one CI embeds (`JAN_CLI_BUILD_VERSION`)
/// when present, otherwise `Cargo.toml`'s.
pub fn build_version() -> &'static str {
    option_env!("JAN_CLI_BUILD_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}
