import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { ensure } from './model.js'
const endpoint = new URL('/mcp', process.env.TYNK_URL || 'http://127.0.0.1:4322')
ensure(
  process.env.TYNK_TOKEN && (endpoint.protocol === 'https:' || endpoint.hostname === '127.0.0.1'),
  '请配置连接',
)
const client = new Client({ name: 'tynk-stdio', version: '2.1.0-rc.1' })
await client.connect(
  new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: 'Bearer ' + process.env.TYNK_TOKEN }, redirect: 'error' },
  }),
)
const server = new Server({ name: 'tynk-stdio', version: '2.1.0-rc.1' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => client.listTools())
server.setRequestHandler(CallToolRequestSchema, async (r) => client.callTool(r.params))
await server.connect(new StdioServerTransport())
