import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hubConnectSources, hubOrigin, MAX_HUBS, parseHubOrigins, withHub } from '../src/shared/hubs.ts';
import { buildCsp } from '../src/main/csp.ts';

test('hubOrigin: http(s) and ws(s) URLs become their http(s) origin', () => {
  assert.equal(hubOrigin('https://bizzi.example.com'), 'https://bizzi.example.com');
  assert.equal(hubOrigin(' https://bizzi.example.com/some/path?x=1#y '), 'https://bizzi.example.com');
  assert.equal(hubOrigin('wss://bizzi.example.com/ws/node'), 'https://bizzi.example.com');
  assert.equal(hubOrigin('ws://192.168.1.5:7777/ws'), 'http://192.168.1.5:7777');
  assert.equal(hubOrigin('http://hub.lan:7777'), 'http://hub.lan:7777');
  assert.equal(hubOrigin('https://user:pw@bizzi.example.com'), 'https://bizzi.example.com');
});

test('hubOrigin: rejects anything that is not a hub URL', () => {
  for (const bad of ['', 'bizzi.example.com', 'file:///etc/passwd', 'javascript:alert(1)', 'app://bizzi/', 'data:text/plain,x', 42, null, undefined, 'https://' + 'a'.repeat(3000)]) {
    assert.equal(hubOrigin(bad), null, String(bad).slice(0, 40));
  }
});

test('hubConnectSources: each origin plus its WebSocket twin', () => {
  assert.deepEqual(hubConnectSources(['https://a.example', 'http://10.0.0.2:7777']), [
    'https://a.example',
    'wss://a.example',
    'http://10.0.0.2:7777',
    'ws://10.0.0.2:7777',
  ]);
});

test('parseHubOrigins: keeps valid, distinct, normalized origins only', () => {
  assert.deepEqual(parseHubOrigins({ hubs: ['https://a.example', 'https://a.example', 'https://b.example/path', 'nope', 7, 'wss://c.example'] }), ['https://a.example']);
  assert.deepEqual(parseHubOrigins(['https://a.example']), ['https://a.example']);
  assert.deepEqual(parseHubOrigins(null), []);
  assert.deepEqual(parseHubOrigins({ hubs: 'https://a.example' }), []);
});

test('withHub: adds or moves to the end, capped', () => {
  assert.deepEqual(withHub(['https://a', 'https://b'], 'https://a'), ['https://b', 'https://a']);
  const many = Array.from({ length: MAX_HUBS }, (_, i) => `https://h${i}.example`);
  const next = withHub(many, 'https://new.example');
  assert.equal(next.length, MAX_HUBS);
  assert.equal(next[0], 'https://h1.example');
  assert.equal(next.at(-1), 'https://new.example');
});

test('CSP: a paired hub is allowed in connect-src, nothing else is', () => {
  const csp = buildCsp({ connect: hubConnectSources(['https://bizzi.example.com']) });
  const connect = csp.split('; ').find((d) => d.startsWith('connect-src '));
  assert.equal(connect, "connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:* https://bizzi.example.com wss://bizzi.example.com");
  assert.ok(!/connect-src[^;]*\b(https|wss):(\s|;|$)/.test(csp), 'no scheme-wide sources');
});
