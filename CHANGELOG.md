# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
for publishable packages such as `@5102a/software-factory`.

## [Unreleased]

## [0.1.2] - 2026-12-13

### Fixed

- Normalized `bin.sf` path and `repository.url` in `apps/software-factory/package.json`.
- Completed end-to-end GitHub Actions OIDC Trusted Publishing (`--provenance`) to npmjs.org under `@5102a/software-factory`.

## [0.1.1] - 2026-12-13

### Changed

- Published npm package scope aligned to `@5102a/software-factory` for npmjs.org Trusted Publishing (OIDC).
- Upgraded GitHub Actions workflows to Node 24 native pinned commit SHAs.

## [0.1.0] - 2026-12-13

### Added

- Open-source Personal HQ control-plane template (`AGENTS.md`, `GOALS.md`, `REGISTRY.md`, `BRIEFING_TEMPLATE.md`) with strict `.gitignore` separation for private runtime data.
- `@personal-hq/software-factory` (`apps/software-factory`) v0.1.0:
  - Core Kernel SDK (`@personal-hq/software-factory/sdk`), CLI (`sf`), MCP Server (Stdio + Streamable HTTP `/mcp`), HTTP REST + WebSocket/SSE daemon, and zero-build Web Control Panel.
  - Unified single-track transport mode (`aether-hub` via AetherDesk A2A Hub or `local-only` direct CLI) with interactive SVG A2A topology graph and structured view toggle.
  - Declarative `factory.yaml` role capability matrix, heterogeneous agent profile compilation, isolated Git worktree execution, deterministic + blind holdout + independent review gates.
- Project-level Agent Skills under `.agents/skills/`:
  - `software-factory-ops`
  - `workorder-authoring`
  - `oss-hygiene-check`
- Open-source governance suite (`LICENSE` Apache-2.0, `NOTICE`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `SUPPORT.md`, Issue/PR templates, `CODEOWNERS`, Dependabot) and GitHub Actions CI + release workflows.
