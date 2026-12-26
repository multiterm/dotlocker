# Package layout

Dotlocker keeps the host-launched stdio MCP tool, site and web UI in `packages/apps`. The full CLI, lightweight client, server, browser-safe shared contracts and UI libraries live in `packages/libs`. MCP is not a hosted service. The lightweight client is private in this workspace; packed tests are not release evidence.

The `@dotlocker/dotlocker` package builds the dashboard and embeds its static output so one installed binary can serve APIs and administration UI.
