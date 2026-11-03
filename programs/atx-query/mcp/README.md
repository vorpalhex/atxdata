# MCP frontend (reserved)

`src/` and `test/` reserve space for the future atx-query MCP frontend.
No server, tools, transport, SDK, authentication or dependencies are implemented yet.

The future frontend will access Manticore over the Compose network at
`http://manticore:9308`. The search protocol should remain independent of any
particular operator's corpus, hostnames, credentials or deployment layout.
