---
"@b00dea/cockpit": patch
---

`approve` records an MCP server as `sha256:<hex>` in `[mcp.approved]`, so secret scanners stop taking the checksum beside a
server's name for its API key. Approvals recorded as bare hex still count.
