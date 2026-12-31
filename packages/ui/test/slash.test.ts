import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCommand, builtinCommand, commandDetail, effortCommand, effortQuery, effortRefusal, effortStart, matchCommands, matchEfforts, sessionCommands, slashQuery } from '../src/lib/slash.ts';

test('bizzi commands come first, agent commands are normalized and deduped', () => {
  const cmds = sessionCommands([{ name: '/review', description: 'Review a PR' }, { name: 'compact' }, { name: 'clear' }, { name: 'new' }, { name: 'review' }, { name: 'bad name' }]);
  assert.deepEqual(
    cmds.map((c) => c.name),
    ['clear', 'review', 'compact'],
  );
  assert.equal(cmds[0]!.builtin, true);
  assert.equal(cmds[1]!.description, 'Review a PR');
  assert.deepEqual(sessionCommands(undefined).map((c) => c.name), ['clear']);
});

test('slashQuery only while typing the first word of a draft that starts with /', () => {
  assert.equal(slashQuery('/', 1), '');
  assert.equal(slashQuery('/cle', 4), 'cle');
  assert.equal(slashQuery('/clear now', 10), null);
  assert.equal(slashQuery('/clear ', 7), null);
  assert.equal(slashQuery('fix /clear', 10), null);
  assert.equal(slashQuery('/clear', 0), null);
});

test('matchCommands ranks prefixes first and keeps order otherwise', () => {
  const cmds = sessionCommands([{ name: 'review' }, { name: 'security-review' }, { name: 'compact' }]);
  assert.deepEqual(matchCommands(cmds, '').map((c) => c.name), ['clear', 'review', 'security-review', 'compact']);
  assert.deepEqual(matchCommands(cmds, 're').map((c) => c.name), ['reset', 'review', 'security-review']);
  assert.deepEqual(matchCommands(cmds, 'c').map((c) => c.name), ['clear', 'compact', 'security-review']);
  assert.deepEqual(matchCommands(cmds, 'zzz'), []);
});

test('builtinCommand recognizes /clear and its aliases, alone', () => {
  assert.equal(builtinCommand('/clear'), 'clear');
  assert.equal(builtinCommand('  /reset \n'), 'clear');
  assert.equal(builtinCommand('/NEW'), 'clear');
  assert.equal(builtinCommand('/clear the cache please'), null);
  assert.equal(builtinCommand('/compact'), null);
  assert.equal(builtinCommand('clear'), null);
});

test('applyCommand replaces the first word and puts the caret after one space', () => {
  assert.deepEqual(applyCommand('/re', { name: 'review' }), { text: '/review ', caret: 8 });
  assert.deepEqual(applyCommand('/re 123', { name: 'review' }), { text: '/review 123', caret: 8 });
});

test('aliases show up in the menu under the name you typed', () => {
  const cmds = sessionCommands([{ name: 'review' }, { name: 'compact' }]);
  const n = matchCommands(cmds, 'n');
  assert.deepEqual(n.map((c) => c.name), ['new']);
  assert.equal(n[0]!.aliasOf, 'clear');
  assert.equal(n[0]!.builtin, true);
  assert.deepEqual(matchCommands(cmds, 're').map((c) => c.name), ['reset', 'review']);
  // The canonical name wins when it matches too; the aliases aren't listed twice.
  assert.deepEqual(matchCommands(cmds, '').map((c) => c.name), ['clear', 'review', 'compact']);
  assert.deepEqual(matchCommands(cmds, 'cl').map((c) => c.name), ['clear']);
  assert.match(commandDetail(cmds[0]!)!, /also \/new, \/reset$/);
  assert.match(commandDetail(n[0]!)!, /same as \/clear$/);
  assert.equal(commandDetail({ name: 'compact' }), undefined);
  assert.equal(builtinCommand(`/${n[0]!.name}`), 'clear');
});

test('/mcp is bizzi\'s only where the session shows an MCP list; elsewhere it goes to the agent', () => {
  const advertised = [{ name: 'mcp', description: 'Manage MCP servers' }, { name: 'compact' }];
  assert.deepEqual(sessionCommands(advertised).map((c) => [c.name, c.builtin ?? false]), [['clear', true], ['mcp', false], ['compact', false]]);
  assert.deepEqual(sessionCommands(advertised, { mcp: true }).map((c) => [c.name, c.builtin ?? false]), [['clear', true], ['mcp', true], ['compact', false]]);
  assert.equal(builtinCommand('/mcp'), null);
  assert.equal(builtinCommand(' /MCP ', { mcp: true }), 'mcp');
  assert.equal(builtinCommand('/mcp reconnect linear', { mcp: true }), null);
  assert.equal(builtinCommand('/clear', { mcp: true }), 'clear');
});

test('/effort is bizzi\'s where the model has levels, and lists them as its argument', () => {
  const advertised = [{ name: 'effort', description: 'Set effort level' }];
  assert.deepEqual(sessionCommands(advertised).map((c) => [c.name, c.builtin ?? false]), [['clear', true], ['effort', false]]);
  assert.deepEqual(sessionCommands(advertised, { effort: true }).map((c) => [c.name, c.builtin ?? false]), [['clear', true], ['effort', true]]);
  assert.equal(builtinCommand('/effort'), null);
  assert.equal(builtinCommand('/effort ', { effort: true }), 'effort');
  assert.equal(effortQuery('/effort', 7), null);
  assert.equal(effortQuery('/effort ', 8), '');
  assert.equal(effortQuery('/effort hi', 10), 'hi');
  assert.equal(effortQuery('/effort hi', 3), null, 'the caret is back in the command name');
  assert.equal(effortQuery('/effort high please', 19), null);
  assert.equal(effortQuery('/efforts ', 9), null);
});

test('effort levels match by prefix, start on the current one, and only real ones are set', () => {
  const levels = ['low', 'medium', 'high', 'max'];
  assert.deepEqual(matchEfforts(levels, ''), levels);
  assert.deepEqual(matchEfforts(levels, 'M'), ['medium', 'max']);
  assert.equal(effortStart(levels, '', 'high'), 2);
  assert.equal(effortStart(levels, '', undefined), 0);
  assert.equal(effortStart(['medium', 'max'], 'm', 'max'), 0);
  assert.equal(effortCommand(' /effort HIGH ', levels), 'high');
  assert.equal(effortCommand('/effort xhigh', levels), null);
  assert.equal(effortCommand('/effort auto', levels), null);
  assert.equal(effortCommand('/effort', levels), null);
  assert.match(effortRefusal('/effort xhigh', levels, undefined)!, /low, medium, high, max/);
  assert.equal(effortRefusal('/effort auto', levels, [{ name: 'effort' }]), null, 'the agent has its own /effort');
  assert.equal(effortRefusal('/effort high', levels, undefined), null);
  assert.equal(effortRefusal('/effort xhigh', [], undefined), null);
});
