import http from 'node:http';
import { createStore } from './store.js';

const store = createStore();

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const match = url.pathname.match(/^\/todos\/(\d+)$/);

  if (url.pathname === '/todos' && req.method === 'GET') {
    return send(res, 200, store.list());
  }
  if (url.pathname === '/todos' && req.method === 'POST') {
    const { title } = await readJson(req);
    return send(res, 201, store.add(title));
  }
  if (match && req.method === 'PATCH') {
    const todo = store.update(Number(match[1]), await readJson(req));
    return todo ? send(res, 200, todo) : send(res, 404, { error: 'not found' });
  }
  send(res, 404, { error: 'not found' });
});

if (process.argv[1] === new URL(import.meta.url).pathname) {
  server.listen(3000, () => console.log('todo-api on http://localhost:3000'));
}
