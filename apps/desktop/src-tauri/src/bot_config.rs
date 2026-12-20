//! M2-03 read-only Bot configuration catalog for Software Factory.
//!
//! The host reads a factory's Bot/Provider/role catalog through fixed loopback
//! SF `GET` paths using the existing [`SfClient`] (loopback-pinned, read-only
//! 401 refresh retry once). Every response is projected through an explicit
//! whitelist into camelCase DTOs: credentials, raw YAML, absolute paths and
//! internal config paths never cross the IPC boundary. Only field *names* that
//! were stripped are reported in `redactedFields`.
//!
//! This module never writes YAML/JSON and never calls SF's `POST .../compile`
//! endpoint. Role compile preview, field-level diff, blocking validation and
//! the deterministic in-memory preview receipt are computed by the renderer.

use crate::sanitize::sanitize_text;
use crate::sf_client::{AuthMode, SfClient, SfError, SfErrorCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const FACTORIES_PATH: &str = "/api/v1/factories";
const MAX_IDENTIFIER_LEN: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BotConfigErrorKind {
    InvalidRequest,
    Blocked,
    Forbidden,
    NotFound,
    RateLimited,
    Upstream,
    Unavailable,
    AuthStale,
}

/// Host-side read error for `sf_bot_catalog`. Only the stable code crosses
/// the IPC boundary; the detail is sanitized and kept for diagnostics/tests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotConfigError {
    kind: BotConfigErrorKind,
    detail: String,
}

impl BotConfigError {
    fn new(kind: BotConfigErrorKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: sanitize_text(&detail.into()),
        }
    }

    pub fn invalid_request(detail: impl Into<String>) -> Self {
        Self::new(BotConfigErrorKind::InvalidRequest, detail)
    }

    pub fn blocked(detail: impl Into<String>) -> Self {
        Self::new(BotConfigErrorKind::Blocked, detail)
    }

    pub fn forbidden(detail: impl Into<String>) -> Self {
        Self::new(BotConfigErrorKind::Forbidden, detail)
    }

    pub fn not_found(detail: impl Into<String>) -> Self {
        Self::new(BotConfigErrorKind::NotFound, detail)
    }

    pub fn rate_limited(detail: impl Into<String>) -> Self {
        Self::new(BotConfigErrorKind::RateLimited, detail)
    }

    pub fn upstream(detail: impl Into<String>) -> Self {
        Self::new(BotConfigErrorKind::Upstream, detail)
    }

    pub fn unavailable(detail: impl Into<String>) -> Self {
        Self::new(BotConfigErrorKind::Unavailable, detail)
    }

    pub fn auth_stale(detail: impl Into<String>) -> Self {
        Self::new(BotConfigErrorKind::AuthStale, detail)
    }

    /// Stable host error code. The string literals are extracted by
    /// `errors.hostContract.test.ts`, so only registered codes may appear here.
    pub fn code(&self) -> &'static str {
        match self.kind {
            BotConfigErrorKind::InvalidRequest => "BOT_CONFIG_INVALID_REQUEST",
            BotConfigErrorKind::Blocked => "BOT_CONFIG_BLOCKED",
            BotConfigErrorKind::Forbidden => "BOT_CONFIG_FORBIDDEN",
            BotConfigErrorKind::NotFound => "BOT_CONFIG_NOT_FOUND",
            BotConfigErrorKind::RateLimited => "BOT_CONFIG_RATE_LIMITED",
            BotConfigErrorKind::Upstream => "BOT_CONFIG_UPSTREAM",
            BotConfigErrorKind::Unavailable => "SF_UNAVAILABLE",
            BotConfigErrorKind::AuthStale => "SF_AUTH_STALE",
        }
    }

    pub fn detail(&self) -> &str {
        &self.detail
    }
}

fn map_sf_error(error: SfError) -> BotConfigError {
    match error.code {
        SfErrorCode::Unauthorized
        | SfErrorCode::CredentialUnavailable
        | SfErrorCode::CredentialFormat
        | SfErrorCode::InvalidCredential => {
            BotConfigError::auth_stale(sanitize_text(&error.message))
        }
        SfErrorCode::Forbidden => BotConfigError::forbidden(sanitize_text(&error.message)),
        SfErrorCode::NotFound => BotConfigError::not_found(sanitize_text(&error.message)),
        SfErrorCode::RateLimited => BotConfigError::rate_limited(sanitize_text(&error.message)),
        SfErrorCode::Timeout
        | SfErrorCode::ConnectFailed
        | SfErrorCode::ConnectionClosed
        | SfErrorCode::DnsResolutionFailed
        | SfErrorCode::NonLoopbackResolved
        | SfErrorCode::MixedLoopbackResolved => {
            BotConfigError::unavailable(sanitize_text(&error.message))
        }
        SfErrorCode::InvalidUrl
        | SfErrorCode::LoopbackRequired
        | SfErrorCode::RedirectBlocked
        | SfErrorCode::InvalidPath => BotConfigError::blocked(sanitize_text(&error.message)),
        SfErrorCode::Conflict
        | SfErrorCode::UpstreamServer
        | SfErrorCode::HttpFailure
        | SfErrorCode::Protocol
        | SfErrorCode::Cancelled
        | SfErrorCode::BufferRejected => BotConfigError::upstream(sanitize_text(&error.message)),
    }
}

fn validate_identifier(field: &str, raw: &str) -> Result<String, BotConfigError> {
    let value = raw.trim();
    if value.is_empty() || value.len() > MAX_IDENTIFIER_LEN {
        return Err(BotConfigError::invalid_request(format!(
            "{field} must be 1-{MAX_IDENTIFIER_LEN} characters"
        )));
    }
    let bytes = value.as_bytes();
    let first_ok = bytes[0].is_ascii_alphanumeric();
    let rest_ok = bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    if !first_ok || !rest_ok {
        return Err(BotConfigError::invalid_request(format!(
            "{field} contains unsupported characters"
        )));
    }
    Ok(value.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BotHealthStatus {
    Healthy,
    Degraded,
    Offline,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotTargetDto {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotCapabilitiesDto {
    pub tools_allow: Option<Vec<String>>,
    pub tools_deny: Vec<String>,
    pub mcp_allow: Option<Vec<String>>,
    pub mcp_deny: Vec<String>,
    pub skills: Vec<String>,
    pub read_dirs: Option<Vec<String>>,
    pub write_dirs: Option<Vec<String>>,
    pub deny_dirs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotProviderDto {
    pub id: String,
    pub kind: Option<String>,
    pub preset: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub peer: Option<String>,
    pub agent_id: Option<String>,
    pub remote_mode: Option<String>,
    pub from_shared_pool: Option<bool>,
    pub health: BotHealthStatus,
    pub health_detail: Option<String>,
    pub redacted_fields: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotRoleDto {
    pub name: String,
    pub primary: Option<BotTargetDto>,
    pub fallback: Vec<BotTargetDto>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub escalate_after_failures: Option<u64>,
    pub native_agent: Option<String>,
    pub source_format: Option<String>,
    pub persona_title: Option<String>,
    pub capabilities: Option<BotCapabilitiesDto>,
    pub health: BotHealthStatus,
    pub redacted_fields: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotRoleOverrideDto {
    pub primary: Option<BotTargetDto>,
    pub fallback: Option<Vec<BotTargetDto>>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub native_agent: Option<String>,
    pub capabilities: Option<BotCapabilitiesDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotProjectDto {
    pub id: String,
    pub name: Option<String>,
    pub default_pipeline: Option<String>,
    pub risk_level: Option<String>,
    pub forbidden_paths: Option<Vec<String>>,
    pub allowed_paths: Option<Vec<String>>,
    pub capabilities: Option<BotCapabilitiesDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotPipelineDto {
    pub id: String,
    pub name: Option<String>,
    pub stages: Option<Vec<String>>,
    pub reasoning_effort: Option<String>,
    pub roles: Option<BTreeMap<String, String>>,
    pub role_overrides: Option<BTreeMap<String, BotRoleOverrideDto>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWorkOrderSummaryDto {
    pub id: String,
    pub title: Option<String>,
    pub risk_level: Option<String>,
    pub project_id: Option<String>,
    pub pipeline_id: Option<String>,
    pub detail_available: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotCatalogHealthDto {
    pub aether_hub_online: Option<bool>,
    pub source: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotCatalogDto {
    pub factory_id: String,
    pub factory_name: Option<String>,
    pub transport_mode: Option<String>,
    pub providers: Vec<BotProviderDto>,
    pub roles: Vec<BotRoleDto>,
    pub projects: Vec<BotProjectDto>,
    pub pipelines: Vec<BotPipelineDto>,
    pub work_orders: Vec<BotWorkOrderSummaryDto>,
    pub health: BotCatalogHealthDto,
    pub gaps: Vec<String>,
}

#[derive(Clone)]
pub struct BotConfigService {
    client: SfClient,
}

impl BotConfigService {
    pub fn new(client: SfClient) -> Self {
        Self { client }
    }

    async fn get_json(&self, path: &str) -> Result<Value, BotConfigError> {
        match self
            .client
            .get_json(path, AuthMode::BearerIfAvailable)
            .await
        {
            Ok(response) => Ok(response.body),
            Err(error) => Err(map_sf_error(error)),
        }
    }

    async fn resolve_factory_id(
        &self,
        requested: Option<String>,
    ) -> Result<(String, Value), BotConfigError> {
        let requested = match requested {
            Some(raw) if !raw.trim().is_empty() => Some(validate_identifier("factoryId", &raw)?),
            _ => None,
        };
        let list = self.get_json(FACTORIES_PATH).await?;
        let factories = list
            .get("factories")
            .and_then(Value::as_array)
            .ok_or_else(|| BotConfigError::upstream("factories response is missing factories"))?;
        let exists = |id: &str| {
            factories
                .iter()
                .any(|entry| entry.get("id").and_then(Value::as_str) == Some(id))
        };
        if let Some(id) = requested {
            if !exists(&id) {
                return Err(BotConfigError::not_found("requested factory was not found"));
            }
            return Ok((id, list));
        }
        let default_id = list
            .get("defaultFactoryId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| BotConfigError::not_found("no default factory is registered"))?;
        let default_id = validate_identifier("defaultFactoryId", default_id)?;
        if !exists(&default_id) {
            return Err(BotConfigError::not_found(
                "default factory is not registered",
            ));
        }
        Ok((default_id, list))
    }

    /// Read the complete, desensitized Bot configuration catalog for one
    /// factory. Uses only fixed GET paths; never writes and never compiles.
    pub async fn catalog(
        &self,
        factory_id: Option<String>,
    ) -> Result<BotCatalogDto, BotConfigError> {
        let (factory_id, _list) = self.resolve_factory_id(factory_id).await?;
        let mut gaps: BTreeSet<String> = BTreeSet::new();

        let config_body = self.get_json(&factory_path(&factory_id, "config")).await?;
        let config = extract_factory_config(&config_body)?;

        let factory_name = config
            .get("metadata")
            .and_then(|metadata| str_field(metadata, "name"));
        let transport_mode = config
            .get("runtime")
            .and_then(|runtime| str_field(runtime, "transportMode"));

        let mut providers = parse_providers(config, &mut gaps);
        let mut roles = parse_roles(config, &mut gaps);

        let projects = self.load_projects(&factory_id, &mut gaps).await?;
        let pipelines = self.load_pipelines(&factory_id, &mut gaps).await?;
        let work_orders = self.load_work_orders(&factory_id, &mut gaps).await?;
        if !work_orders.is_empty() {
            gaps.insert("work-order-detail-unavailable".to_string());
        }

        let agents = self.load_agents(&factory_id, &mut gaps).await;
        let provider_health = apply_agent_health(&mut providers, &agents);
        for role in &mut roles {
            if role.source_format.is_none() {
                role.source_format = agents.role_source_formats.get(&role.name).cloned();
            }
            if role.persona_title.is_none() {
                role.persona_title = agents.role_titles.get(&role.name).cloned();
            }
            role.health = role_health(role, &provider_health);
        }

        let health = BotCatalogHealthDto {
            aether_hub_online: agents.hub_online,
            source: agents.hub_source.to_string(),
            detail: agents.hub_detail.clone(),
        };

        Ok(BotCatalogDto {
            factory_id,
            factory_name,
            transport_mode,
            providers,
            roles,
            projects,
            pipelines,
            work_orders,
            health,
            gaps: gaps.into_iter().collect(),
        })
    }

    async fn load_projects(
        &self,
        factory_id: &str,
        gaps: &mut BTreeSet<String>,
    ) -> Result<Vec<BotProjectDto>, BotConfigError> {
        let body = self.get_json(&factory_path(factory_id, "projects")).await?;
        let list = body
            .get("projects")
            .and_then(Value::as_array)
            .ok_or_else(|| BotConfigError::upstream("projects response is missing projects"))?;
        let mut out = Vec::new();
        for entry in list {
            let Some(raw_id) = entry.get("id").and_then(Value::as_str) else {
                gaps.insert("project-id-missing".to_string());
                continue;
            };
            let project_id = match validate_identifier("projectId", raw_id) {
                Ok(id) => id,
                Err(_) => {
                    gaps.insert("invalid-project-id-skipped".to_string());
                    continue;
                }
            };
            let detail = self
                .get_json(&factory_path(factory_id, &format!("projects/{project_id}")))
                .await?;
            out.push(parse_project(
                &project_id,
                entry,
                detail.get("config"),
                gaps,
            ));
        }
        Ok(out)
    }

    async fn load_pipelines(
        &self,
        factory_id: &str,
        gaps: &mut BTreeSet<String>,
    ) -> Result<Vec<BotPipelineDto>, BotConfigError> {
        let body = self
            .get_json(&factory_path(factory_id, "pipelines"))
            .await?;
        let list = body
            .get("pipelines")
            .and_then(Value::as_array)
            .ok_or_else(|| BotConfigError::upstream("pipelines response is missing pipelines"))?;
        let mut out = Vec::new();
        for entry in list {
            let Some(raw_id) = entry.get("id").and_then(Value::as_str) else {
                gaps.insert("pipeline-id-missing".to_string());
                continue;
            };
            let pipeline_id = match validate_identifier("pipelineId", raw_id) {
                Ok(id) => id,
                Err(_) => {
                    gaps.insert("invalid-pipeline-id-skipped".to_string());
                    continue;
                }
            };
            let detail = self
                .get_json(&factory_path(
                    factory_id,
                    &format!("pipelines/{pipeline_id}"),
                ))
                .await?;
            out.push(parse_pipeline(
                &pipeline_id,
                entry,
                detail.get("config"),
                gaps,
            ));
        }
        Ok(out)
    }

    async fn load_work_orders(
        &self,
        factory_id: &str,
        gaps: &mut BTreeSet<String>,
    ) -> Result<Vec<BotWorkOrderSummaryDto>, BotConfigError> {
        let body = self.get_json(&factory_path(factory_id, "specs")).await?;
        let list = body
            .get("specs")
            .and_then(Value::as_array)
            .ok_or_else(|| BotConfigError::upstream("specs response is missing specs"))?;
        let mut out = Vec::new();
        for entry in list {
            let Some(id) = entry.get("id").and_then(Value::as_str) else {
                gaps.insert("work-order-id-missing".to_string());
                continue;
            };
            let id = sanitize_text(id.trim());
            if id.is_empty() {
                gaps.insert("work-order-id-missing".to_string());
                continue;
            }
            out.push(BotWorkOrderSummaryDto {
                id,
                title: str_field(entry, "title"),
                risk_level: str_field(entry, "riskLevel"),
                project_id: str_field(entry, "projectId"),
                pipeline_id: str_field(entry, "pipelineId"),
                detail_available: false,
            });
        }
        Ok(out)
    }

    async fn load_agents(&self, factory_id: &str, gaps: &mut BTreeSet<String>) -> AgentHealth {
        let path = factory_path(factory_id, "agents");
        let body = match self.get_json(&path).await {
            Ok(body) => body,
            Err(_) => {
                gaps.insert("aether-hub-health-unavailable".to_string());
                return AgentHealth {
                    hub_online: None,
                    hub_source: "unavailable",
                    hub_detail: Some("aether hub health unavailable".to_string()),
                    from_shared_pool: BTreeMap::new(),
                    role_source_formats: BTreeMap::new(),
                    role_titles: BTreeMap::new(),
                    catalog: None,
                };
            }
        };

        let hub = body.get("aetherHub").and_then(Value::as_object);
        let hub_online = hub
            .and_then(|object| object.get("online"))
            .and_then(Value::as_bool);
        let (hub_detail, hub_source) = match hub_online {
            Some(true) => ("aether hub online".to_string(), "sf-agents"),
            Some(false) => ("aether hub offline".to_string(), "sf-agents"),
            None => ("aether hub online state unknown".to_string(), "sf-agents"),
        };
        let hub_detail = if hub_online.is_none() {
            hub_detail
        } else if let Some(error) = hub
            .and_then(|object| object.get("error"))
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
        {
            sanitize_text(error)
        } else {
            hub_detail
        };

        let mut from_shared_pool = BTreeMap::new();
        if let Some(entries) = body.get("providers").and_then(Value::as_array) {
            for entry in entries {
                let Some(id) = entry.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if let Some(flag) = entry.get("fromSharedPool").and_then(Value::as_bool) {
                    from_shared_pool.insert(sanitize_text(id), flag);
                }
            }
        }

        let catalog = hub
            .and_then(|object| object.get("catalog"))
            .and_then(parse_agent_catalog);
        if catalog.is_none() && hub_online == Some(true) {
            gaps.insert("aether-hub-catalog-unavailable".to_string());
        }

        let mut role_source_formats = BTreeMap::new();
        let mut role_titles = BTreeMap::new();
        if let Some(entries) = body.get("roles").and_then(Value::as_array) {
            for entry in entries {
                let Some(name) = entry.get("role").and_then(Value::as_str) else {
                    continue;
                };
                let name = sanitize_text(name);
                if let Some(source_format) = str_field(entry, "sourceFormat") {
                    role_source_formats.insert(name.clone(), source_format);
                }
                if let Some(title) = str_field(entry, "title") {
                    role_titles.insert(name, title);
                }
            }
        }

        AgentHealth {
            hub_online,
            hub_source,
            hub_detail: Some(hub_detail),
            from_shared_pool,
            role_source_formats,
            role_titles,
            catalog,
        }
    }
}

fn factory_path(factory_id: &str, suffix: &str) -> String {
    format!("/api/v1/factories/{factory_id}/{suffix}")
}

fn extract_factory_config(body: &Value) -> Result<&Value, BotConfigError> {
    if let Some(config) = body.get("config").filter(|value| value.is_object()) {
        return Ok(config);
    }
    if body.get("kind").and_then(Value::as_str) == Some("FactoryConfig") {
        return Ok(body);
    }
    Err(BotConfigError::upstream(
        "factory config response is missing config",
    ))
}

fn str_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(sanitize_text)
}

fn bool_field(value: &Value, key: &str) -> Option<bool> {
    value.get(key).and_then(Value::as_bool)
}

fn string_list(value: Option<&Value>) -> Option<Vec<String>> {
    let items = value?.as_array()?;
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for item in items {
        let Some(text) = item.as_str() else {
            continue;
        };
        let text = sanitize_text(text.trim());
        if text.is_empty() {
            continue;
        }
        if seen.insert(text.clone()) {
            out.push(text);
        }
    }
    Some(out)
}

fn normalized_key(key: &str) -> String {
    key.chars()
        .filter(|ch| *ch != '_' && *ch != '-')
        .flat_map(char::to_lowercase)
        .collect()
}

fn is_sensitive_provider_key(key: &str) -> bool {
    matches!(
        normalized_key(key).as_str(),
        "apikey"
            | "apikeyenv"
            | "authtoken"
            | "token"
            | "secret"
            | "password"
            | "passwd"
            | "env"
            | "extraheaders"
            | "headers"
            | "authorization"
            | "privatekey"
            | "credential"
            | "credentials"
            | "command"
            | "args"
            | "baseurl"
            | "cwd"
            | "fromfile"
            | "rawyaml"
    )
}

fn is_whitelisted_provider_key(key: &str) -> bool {
    matches!(
        key,
        "kind" | "preset" | "model" | "reasoningEffort" | "peer" | "agentId" | "remoteMode"
    )
}

fn parse_target(value: Option<&Value>) -> Option<BotTargetDto> {
    let value = value?;
    if let Some(provider) = value.as_str() {
        let provider = sanitize_text(provider.trim());
        if provider.is_empty() {
            return None;
        }
        return Some(BotTargetDto {
            provider: Some(provider),
            model: None,
            reasoning_effort: None,
        });
    }
    let object = value.as_object()?;
    let provider = str_field(value, "provider");
    let model = str_field(value, "model");
    let reasoning_effort = str_field(value, "reasoningEffort");
    if provider.is_none() && model.is_none() && reasoning_effort.is_none() && object.is_empty() {
        return None;
    }
    Some(BotTargetDto {
        provider,
        model,
        reasoning_effort,
    })
}

fn parse_capabilities(
    value: Option<&Value>,
    redacted: &mut BTreeSet<String>,
) -> Option<BotCapabilitiesDto> {
    let value = value?.as_object()?;
    let tools = value.get("tools").and_then(Value::as_object);
    let mcp = value.get("mcpServers").and_then(Value::as_object);
    let directories = value.get("directories").and_then(Value::as_object);

    let mut skills = Vec::new();
    let mut seen_skills = BTreeSet::new();
    if let Some(items) = value.get("skills").and_then(Value::as_array) {
        for item in items {
            let name = if let Some(text) = item.as_str() {
                Some(sanitize_text(text.trim()))
            } else if let Some(object) = item.as_object() {
                if object.contains_key("path") {
                    redacted.insert("capabilities.skills.path".to_string());
                }
                if object
                    .keys()
                    .any(|key| !matches!(key.as_str(), "name" | "path"))
                {
                    redacted.insert("capabilities.skills.metadata".to_string());
                }
                object
                    .get("name")
                    .and_then(Value::as_str)
                    .map(|text| sanitize_text(text.trim()))
            } else {
                None
            };
            if let Some(name) = name {
                if !name.is_empty() && seen_skills.insert(name.clone()) {
                    skills.push(name);
                }
            }
        }
    }

    Some(BotCapabilitiesDto {
        tools_allow: string_list(tools.and_then(|object| object.get("allow"))),
        tools_deny: string_list(tools.and_then(|object| object.get("deny"))).unwrap_or_default(),
        mcp_allow: string_list(mcp.and_then(|object| object.get("allow"))),
        mcp_deny: string_list(mcp.and_then(|object| object.get("deny"))).unwrap_or_default(),
        skills,
        read_dirs: string_list(directories.and_then(|object| object.get("read"))),
        write_dirs: string_list(directories.and_then(|object| object.get("write"))),
        deny_dirs: string_list(directories.and_then(|object| object.get("deny")))
            .unwrap_or_default(),
    })
}

fn parse_providers(config: &Value, gaps: &mut BTreeSet<String>) -> Vec<BotProviderDto> {
    let Some(providers) = config.get("providers").and_then(Value::as_object) else {
        gaps.insert("providers-missing".to_string());
        return Vec::new();
    };
    let mut out = Vec::new();
    for (id, entry) in providers {
        let id = sanitize_text(id.trim());
        if id.is_empty() {
            continue;
        }
        let mut redacted = BTreeSet::new();
        if let Some(object) = entry.as_object() {
            for key in object.keys() {
                if !is_whitelisted_provider_key(key) {
                    let safe_key = sanitize_text(key);
                    if is_sensitive_provider_key(key) || safe_key.as_str() != key.as_str() {
                        redacted.insert(safe_key);
                    }
                }
            }
        }
        out.push(BotProviderDto {
            id,
            kind: str_field(entry, "kind"),
            preset: str_field(entry, "preset"),
            model: str_field(entry, "model"),
            reasoning_effort: str_field(entry, "reasoningEffort"),
            peer: str_field(entry, "peer"),
            agent_id: str_field(entry, "agentId"),
            remote_mode: str_field(entry, "remoteMode"),
            from_shared_pool: None,
            health: BotHealthStatus::Unknown,
            health_detail: Some("health not collected".to_string()),
            redacted_fields: redacted.into_iter().collect(),
        });
    }
    out
}

fn parse_role_override(
    value: &Value,
    redacted: &mut BTreeSet<String>,
) -> Option<BotRoleOverrideDto> {
    let object = value.as_object()?;
    if object.contains_key("fromFile") {
        redacted.insert("fromFile".to_string());
    }
    if let Some(persona) = object.get("persona").and_then(Value::as_object) {
        if persona.contains_key("background") {
            redacted.insert("persona.background".to_string());
        }
        if persona.contains_key("instructions") {
            redacted.insert("persona.instructions".to_string());
        }
    }
    let fallback = value
        .get("fallback")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| parse_target(Some(item)))
                .collect::<Vec<_>>()
        });
    Some(BotRoleOverrideDto {
        primary: parse_target(value.get("primary")),
        fallback,
        model: str_field(value, "model"),
        reasoning_effort: str_field(value, "reasoningEffort"),
        native_agent: str_field(value, "nativeAgent"),
        capabilities: parse_capabilities(value.get("capabilities"), redacted),
    })
}

fn parse_roles(config: &Value, gaps: &mut BTreeSet<String>) -> Vec<BotRoleDto> {
    let Some(roles) = config.get("roles").and_then(Value::as_object) else {
        gaps.insert("roles-missing".to_string());
        return Vec::new();
    };
    let mut out = Vec::new();
    for (name, entry) in roles {
        let name = sanitize_text(name.trim());
        if name.is_empty() {
            continue;
        }
        let mut redacted = BTreeSet::new();
        if let Some(object) = entry.as_object() {
            if object.contains_key("fromFile") {
                redacted.insert("fromFile".to_string());
            }
            if let Some(persona) = object.get("persona").and_then(Value::as_object) {
                if persona.contains_key("background") {
                    redacted.insert("persona.background".to_string());
                }
                if persona.contains_key("instructions") {
                    redacted.insert("persona.instructions".to_string());
                }
            }
        }
        let fallback = entry
            .get("fallback")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| parse_target(Some(item)))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let persona_title = entry
            .get("persona")
            .and_then(|persona| str_field(persona, "title"));
        out.push(BotRoleDto {
            name,
            primary: parse_target(entry.get("primary")),
            fallback,
            model: str_field(entry, "model"),
            reasoning_effort: str_field(entry, "reasoningEffort"),
            escalate_after_failures: entry.get("escalateAfterFailures").and_then(Value::as_u64),
            native_agent: str_field(entry, "nativeAgent"),
            source_format: None,
            persona_title,
            capabilities: parse_capabilities(entry.get("capabilities"), &mut redacted),
            health: BotHealthStatus::Unknown,
            redacted_fields: redacted.into_iter().collect(),
        });
    }
    out
}

fn parse_project(
    id: &str,
    summary: &Value,
    config: Option<&Value>,
    gaps: &mut BTreeSet<String>,
) -> BotProjectDto {
    let Some(config) = config.filter(|value| value.is_object()) else {
        gaps.insert(format!("project-config-unavailable:{id}"));
        return BotProjectDto {
            id: id.to_string(),
            name: str_field(summary, "name"),
            default_pipeline: str_field(summary, "defaultPipeline"),
            risk_level: str_field(summary, "riskLevel"),
            forbidden_paths: None,
            allowed_paths: None,
            capabilities: None,
        };
    };
    let defaults = config.get("defaults");
    let scope = defaults.and_then(|value| value.get("scope"));
    let mut redacted = BTreeSet::new();
    BotProjectDto {
        id: id.to_string(),
        name: config
            .get("metadata")
            .and_then(|metadata| str_field(metadata, "name"))
            .or_else(|| str_field(summary, "name")),
        default_pipeline: defaults
            .and_then(|value| str_field(value, "pipeline"))
            .or_else(|| str_field(summary, "defaultPipeline")),
        risk_level: defaults
            .and_then(|value| str_field(value, "riskLevel"))
            .or_else(|| str_field(summary, "riskLevel")),
        forbidden_paths: string_list(scope.and_then(|value| value.get("forbiddenPaths"))),
        allowed_paths: string_list(scope.and_then(|value| value.get("allowedPaths"))),
        capabilities: parse_capabilities(
            defaults.and_then(|value| value.get("capabilities")),
            &mut redacted,
        ),
    }
}

fn parse_pipeline(
    id: &str,
    summary: &Value,
    config: Option<&Value>,
    gaps: &mut BTreeSet<String>,
) -> BotPipelineDto {
    let Some(config) = config.filter(|value| value.is_object()) else {
        gaps.insert(format!("pipeline-config-unavailable:{id}"));
        return BotPipelineDto {
            id: id.to_string(),
            name: str_field(summary, "name"),
            stages: string_list(summary.get("stages")),
            reasoning_effort: None,
            roles: None,
            role_overrides: None,
        };
    };
    let roles = config.get("roles").and_then(Value::as_object).map(|map| {
        map.iter()
            .filter_map(|(key, value)| {
                let value = value
                    .as_str()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())?;
                Some((sanitize_text(key), sanitize_text(value)))
            })
            .collect::<BTreeMap<_, _>>()
    });
    let mut redacted = BTreeSet::new();
    let role_overrides = config
        .get("roleOverrides")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| {
                    parse_role_override(value, &mut redacted)
                        .map(|override_dto| (sanitize_text(key), override_dto))
                })
                .collect::<BTreeMap<_, _>>()
        });
    BotPipelineDto {
        id: id.to_string(),
        name: config
            .get("metadata")
            .and_then(|metadata| str_field(metadata, "name"))
            .or_else(|| str_field(summary, "name")),
        stages: string_list(config.get("stages")).or_else(|| string_list(summary.get("stages"))),
        reasoning_effort: str_field(config, "reasoningEffort"),
        roles,
        role_overrides,
    }
}

#[derive(Debug, Default)]
struct RemotePeerAvailability {
    online: bool,
    agents: BTreeMap<String, bool>,
}

#[derive(Debug, Default)]
struct AgentCatalog {
    local: BTreeMap<String, bool>,
    remote_peers: BTreeMap<String, RemotePeerAvailability>,
}

fn parse_agent_catalog(value: &Value) -> Option<AgentCatalog> {
    let object = value.as_object()?;
    if object.contains_key("error") {
        return None;
    }
    let has_shape = object.contains_key("local_agents") || object.contains_key("remote_peers");
    if !has_shape {
        return None;
    }
    let mut catalog = AgentCatalog::default();
    if let Some(agents) = object.get("local_agents").and_then(Value::as_array) {
        for agent in agents {
            let Some(id) = agent.get("id").and_then(Value::as_str) else {
                continue;
            };
            let Some(available) = agent.get("available").and_then(Value::as_bool) else {
                continue;
            };
            catalog.local.insert(sanitize_text(id), available);
        }
    }
    if let Some(peers) = object.get("remote_peers").and_then(Value::as_array) {
        for peer in peers {
            let Some(label) = peer.get("peer_label").and_then(Value::as_str) else {
                continue;
            };
            let label = sanitize_text(label);
            let mut availability = RemotePeerAvailability {
                online: bool_field(peer, "online").unwrap_or(false),
                agents: BTreeMap::new(),
            };
            if let Some(agents) = peer.get("agents").and_then(Value::as_array) {
                for agent in agents {
                    let Some(id) = agent.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(available) = agent.get("available").and_then(Value::as_bool) else {
                        continue;
                    };
                    availability.agents.insert(sanitize_text(id), available);
                }
            }
            catalog.remote_peers.insert(label, availability);
        }
    }
    Some(catalog)
}

#[derive(Debug)]
struct AgentHealth {
    hub_online: Option<bool>,
    hub_source: &'static str,
    hub_detail: Option<String>,
    from_shared_pool: BTreeMap<String, bool>,
    role_source_formats: BTreeMap<String, String>,
    role_titles: BTreeMap<String, String>,
    catalog: Option<AgentCatalog>,
}

fn provider_health(
    provider: &BotProviderDto,
    health: &AgentHealth,
) -> (BotHealthStatus, Option<String>) {
    match provider.kind.as_deref() {
        Some("mock") => (
            BotHealthStatus::Healthy,
            Some("mock provider (no external dependency)".to_string()),
        ),
        Some("aether-a2a") => {
            if health.hub_online == Some(false) {
                return (
                    BotHealthStatus::Offline,
                    Some("aether hub offline".to_string()),
                );
            }
            if health.hub_online != Some(true) {
                return (
                    BotHealthStatus::Unknown,
                    Some("aether hub health unknown".to_string()),
                );
            }
            let Some(catalog) = health.catalog.as_ref() else {
                return (
                    BotHealthStatus::Unknown,
                    Some("aether hub catalog unavailable".to_string()),
                );
            };
            let Some(agent_id) = provider.agent_id.as_deref() else {
                return (
                    BotHealthStatus::Unknown,
                    Some("aether agent id missing".to_string()),
                );
            };
            let peer = provider.peer.as_deref().unwrap_or("local");
            if peer == "local" {
                return match catalog.local.get(agent_id) {
                    Some(true) => (
                        BotHealthStatus::Healthy,
                        Some("aether agent available".to_string()),
                    ),
                    Some(false) => (
                        BotHealthStatus::Degraded,
                        Some("aether agent unavailable".to_string()),
                    ),
                    None => (
                        BotHealthStatus::Unknown,
                        Some("aether agent not listed in hub catalog".to_string()),
                    ),
                };
            }
            let Some(remote) = catalog.remote_peers.get(peer) else {
                return (
                    BotHealthStatus::Unknown,
                    Some("aether peer not discovered".to_string()),
                );
            };
            if !remote.online {
                return (
                    BotHealthStatus::Offline,
                    Some("aether peer offline".to_string()),
                );
            }
            match remote.agents.get(agent_id) {
                Some(true) => (
                    BotHealthStatus::Healthy,
                    Some("aether remote agent available".to_string()),
                ),
                Some(false) => (
                    BotHealthStatus::Degraded,
                    Some("aether remote agent unavailable".to_string()),
                ),
                None => (
                    BotHealthStatus::Unknown,
                    Some("aether remote agent not listed on peer".to_string()),
                ),
            }
        }
        _ => (
            BotHealthStatus::Unknown,
            Some("not probed by read-only catalog".to_string()),
        ),
    }
}

fn apply_agent_health(
    providers: &mut [BotProviderDto],
    agents: &AgentHealth,
) -> BTreeMap<String, BotHealthStatus> {
    let mut map = BTreeMap::new();
    for provider in providers.iter_mut() {
        provider.from_shared_pool = agents.from_shared_pool.get(&provider.id).copied();
        let (status, detail) = provider_health(provider, agents);
        provider.health = status;
        provider.health_detail = detail;
        map.insert(provider.id.clone(), status);
    }
    map
}

fn role_health(
    role: &BotRoleDto,
    provider_health: &BTreeMap<String, BotHealthStatus>,
) -> BotHealthStatus {
    let mut targets: Vec<&BotTargetDto> = Vec::new();
    if let Some(primary) = role.primary.as_ref() {
        targets.push(primary);
    }
    targets.extend(role.fallback.iter());
    if targets.is_empty() {
        return BotHealthStatus::Unknown;
    }
    let statuses: Vec<BotHealthStatus> = targets
        .iter()
        .map(|target| {
            target
                .provider
                .as_deref()
                .and_then(|id| provider_health.get(id).copied())
                .unwrap_or(BotHealthStatus::Unknown)
        })
        .collect();
    let primary = statuses[0];
    if primary == BotHealthStatus::Healthy {
        return BotHealthStatus::Healthy;
    }
    if statuses.contains(&BotHealthStatus::Healthy) {
        return BotHealthStatus::Degraded;
    }
    if statuses.contains(&BotHealthStatus::Degraded) {
        return BotHealthStatus::Degraded;
    }
    if statuses.contains(&BotHealthStatus::Offline) {
        return BotHealthStatus::Offline;
    }
    BotHealthStatus::Unknown
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn identifiers_reject_traversal_and_whitespace() {
        assert_eq!(
            validate_identifier("factoryId", "factory-a").expect("valid"),
            "factory-a"
        );
        let too_long = "x".repeat(129);
        for bad in ["", "../escape", "a/b", "a b", "-leading", too_long.as_str()] {
            let error = validate_identifier("factoryId", bad).expect_err("invalid");
            assert_eq!(error.code(), "BOT_CONFIG_INVALID_REQUEST");
        }
    }

    #[test]
    fn sf_errors_map_to_registered_codes() {
        let cases = [
            (SfErrorCode::Unauthorized, "SF_AUTH_STALE"),
            (SfErrorCode::Forbidden, "BOT_CONFIG_FORBIDDEN"),
            (SfErrorCode::NotFound, "BOT_CONFIG_NOT_FOUND"),
            (SfErrorCode::RateLimited, "BOT_CONFIG_RATE_LIMITED"),
            (SfErrorCode::RedirectBlocked, "BOT_CONFIG_BLOCKED"),
            (SfErrorCode::Protocol, "BOT_CONFIG_UPSTREAM"),
            (SfErrorCode::Timeout, "SF_UNAVAILABLE"),
        ];
        for (code, expected) in cases {
            let error = map_sf_error(SfError {
                code,
                message: "synthetic failure".to_string(),
                retryable: false,
                status: None,
                retried_after_refresh: false,
            });
            assert_eq!(error.code(), expected, "{code:?}");
        }
    }

    #[test]
    fn extraction_strips_credentials_paths_and_raw_yaml() {
        let config = json!({
            "kind": "FactoryConfig",
            "metadata": {"name": "Synthetic Factory"},
            "runtime": {"transportMode": "aether-hub"},
            "providers": {
                "local-agy": {
                    "kind": "aether-a2a",
                    "peer": "local",
                    "agentId": "local-agy",
                    "preset": "agy",
                    "model": "model-a",
                    "reasoningEffort": "high",
                    "command": "C:\\Users\\secret\\bin\\agy.exe",
                    "args": ["--token", "sk-synthetic-1234"],
                    "env": {"API_KEY": "sk-synthetic-1234"},
                    "apiKey": "sk-synthetic-1234",
                    "apiKeyEnv": "OPENAI_API_KEY",
                    "authToken": "Bearer secret-token",
                    "baseUrl": "http://203.0.113.9:9999"
                },
                "peer-b": {
                    "kind": "aether-a2a",
                    "peer": "remote-mac",
                    "agentId": "builder-agent",
                    "remoteMode": "patch",
                    "authToken": "hardcoded"
                }
            },
            "roles": {
                "planner": {
                    "primary": "local-agy",
                    "fallback": [{"provider": "peer-b", "model": "model-b"}],
                    "fromFile": "/home/private/agents/planner.md",
                    "persona": {"title": "Planner", "background": "secret background", "instructions": ["do x"]},
                    "capabilities": {
                        "tools": {"allow": ["read_file"], "deny": ["shell_write", "edit"]},
                        "mcpServers": {"deny": ["acp"]},
                        "skills": [{"name": "workorder-authoring", "path": "C:\\Users\\private\\skill\\SKILL.md"}],
                        "directories": {"read": ["docs/**"], "deny": [".env*"]}
                    }
                }
            }
        });
        let mut gaps = BTreeSet::new();
        let mut providers = parse_providers(&config, &mut gaps);
        let mut roles = parse_roles(&config, &mut gaps);
        let agents = AgentHealth {
            hub_online: Some(true),
            hub_source: "sf-agents",
            hub_detail: Some("aether hub online".to_string()),
            from_shared_pool: BTreeMap::from([("local-agy".to_string(), true)]),
            role_source_formats: BTreeMap::new(),
            role_titles: BTreeMap::new(),
            catalog: parse_agent_catalog(&json!({
                "local_agents": [{"id": "local-agy", "available": true}],
                "remote_peers": [{"peer_label": "remote-mac", "online": true, "agents": [{"id": "builder-agent", "available": false}]}]
            })),
        };
        let health = apply_agent_health(&mut providers, &agents);
        for role in &mut roles {
            role.health = role_health(role, &health);
        }

        let serialized = serde_json::to_string(&(providers.clone(), roles.clone())).expect("json");
        for forbidden in [
            "sk-synthetic-1234",
            "secret-token",
            "OPENAI_API_KEY",
            "203.0.113.9",
            "C:\\\\Users",
            "/home/private",
            "secret background",
            "SKILL.md",
            "hardcoded",
        ] {
            assert!(
                !serialized.contains(forbidden),
                "leaked {forbidden}: {serialized}"
            );
        }

        let local = providers
            .iter()
            .find(|p| p.id == "local-agy")
            .expect("provider");
        assert_eq!(local.health, BotHealthStatus::Healthy);
        assert_eq!(local.from_shared_pool, Some(true));
        assert_eq!(local.model.as_deref(), Some("model-a"));
        for field in [
            "args",
            "apiKey",
            "apiKeyEnv",
            "authToken",
            "baseUrl",
            "command",
            "env",
        ] {
            assert!(
                local.redacted_fields.contains(&field.to_string()),
                "missing redacted field {field}: {:?}",
                local.redacted_fields
            );
        }

        let peer = providers.iter().find(|p| p.id == "peer-b").expect("peer");
        assert_eq!(peer.health, BotHealthStatus::Degraded);

        let planner = roles.iter().find(|r| r.name == "planner").expect("role");
        assert_eq!(planner.health, BotHealthStatus::Healthy);
        assert_eq!(planner.persona_title.as_deref(), Some("Planner"));
        assert!(planner.redacted_fields.contains(&"fromFile".to_string()));
        assert!(planner
            .redacted_fields
            .contains(&"capabilities.skills.path".to_string()));
        let caps = planner.capabilities.as_ref().expect("caps");
        assert_eq!(
            caps.tools_allow.as_deref(),
            Some(&["read_file".to_string()][..])
        );
        assert_eq!(
            caps.tools_deny,
            vec!["shell_write".to_string(), "edit".to_string()]
        );
        assert_eq!(caps.skills, vec!["workorder-authoring".to_string()]);
    }

    #[test]
    fn hub_offline_and_missing_catalog_degrade_health_honestly() {
        let provider = BotProviderDto {
            id: "peer".to_string(),
            kind: Some("aether-a2a".to_string()),
            preset: None,
            model: None,
            reasoning_effort: None,
            peer: Some("local".to_string()),
            agent_id: Some("agent-1".to_string()),
            remote_mode: None,
            from_shared_pool: None,
            health: BotHealthStatus::Unknown,
            health_detail: None,
            redacted_fields: Vec::new(),
        };
        let offline = AgentHealth {
            hub_online: Some(false),
            hub_source: "sf-agents",
            hub_detail: Some("aether hub offline".to_string()),
            from_shared_pool: BTreeMap::new(),
            role_source_formats: BTreeMap::new(),
            role_titles: BTreeMap::new(),
            catalog: None,
        };
        assert_eq!(
            provider_health(&provider, &offline).0,
            BotHealthStatus::Offline
        );

        let no_catalog = AgentHealth {
            hub_online: Some(true),
            hub_source: "sf-agents",
            hub_detail: Some("aether hub online".to_string()),
            from_shared_pool: BTreeMap::new(),
            role_source_formats: BTreeMap::new(),
            role_titles: BTreeMap::new(),
            catalog: None,
        };
        assert_eq!(
            provider_health(&provider, &no_catalog).0,
            BotHealthStatus::Unknown
        );

        let no_hub = AgentHealth {
            hub_online: None,
            hub_source: "unavailable",
            hub_detail: Some("aether hub health unavailable".to_string()),
            from_shared_pool: BTreeMap::new(),
            role_source_formats: BTreeMap::new(),
            role_titles: BTreeMap::new(),
            catalog: None,
        };
        assert_eq!(
            provider_health(&provider, &no_hub).0,
            BotHealthStatus::Unknown
        );
    }

    #[test]
    fn contract_fixture_round_trips_through_catalog_dto() {
        const CONTRACT_FIXTURE: &str = include_str!("../../src/ipc/botConfigContract.json");
        let fixture: Value = serde_json::from_str(CONTRACT_FIXTURE).expect("fixture json");
        let sample = fixture.get("catalog").expect("catalog fixture");
        let catalog: BotCatalogDto =
            serde_json::from_value(sample.clone()).expect("catalog fixture deserializes");
        let reserialized = serde_json::to_value(&catalog).expect("catalog serializes");
        assert_eq!(reserialized, *sample);
    }
}
