#!/usr/bin/env node
import net from 'node:net';

const socketPath = process.env.MCP_UNIX_SOCKET_PATH;
if (!socketPath || socketPath.trim().length === 0) {
  process.stderr.write('mcp-stdio-bridge: MCP_UNIX_SOCKET_PATH is required.\n');
  process.exit(1);
}

const socket = net.createConnection({path: socketPath});

socket.on('error', (err) => {
  process.stderr.write(`mcp-stdio-bridge: socket error: ${err.message}\n`);
  process.exit(1);
});
socket.on('close', () => {
  process.exit(0);
});

process.stdin.on('error', (err) => {
  process.stderr.write(`mcp-stdio-bridge: stdin error: ${err.message}\n`);
  socket.destroy();
});
process.stdout.on('error', (err) => {
  process.stderr.write(`mcp-stdio-bridge: stdout error: ${err.message}\n`);
  socket.destroy();
});

process.stdin.pipe(socket);
socket.pipe(process.stdout);

const shutdown = () => {
  socket.end();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
