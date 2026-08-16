const fs = require('fs');
const path = require('path');
const {
  AGENT_MESSAGE_CATALOG,
  routeDefinitionFor,
} = require('../src/agent-message-catalog');

describe('Agent production message catalog', () => {
  test('covers every registered handler exactly once', () => {
    const routerSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'agent', 'src', 'agent-message-router.js'),
      'utf8'
    );
    const registrationBlocks = [...routerSource.matchAll(/register\(\[([\s\S]*?)\],/g)]
      .map(match => match[1]);
    const routedTypes = registrationBlocks
      .flatMap(block => [...block.matchAll(/'([^']+)'/g)].map(match => match[1]))
      .sort();
    const catalogTypes = AGENT_MESSAGE_CATALOG.map(route => route.cc_type).sort();

    expect(new Set(catalogTypes).size).toBe(catalogTypes.length);
    expect(new Set(routedTypes).size).toBe(routedTypes.length);
    expect(catalogTypes).toEqual(routedTypes);
    expect(routerSource).not.toContain('switch (data.cc_type)');
  });

  test('declares an owner, response contract, and priority for every route', () => {
    for (const route of AGENT_MESSAGE_CATALOG) {
      expect(route).toEqual({
        cc_type: expect.any(String),
        handler: expect.any(String),
        response: expect.any(String),
        priority: expect.stringMatching(/^P[0-2]$/),
      });
      expect(routeDefinitionFor(route.cc_type)).toBe(route);
    }
    expect(routeDefinitionFor('future_unknown_request')).toBeNull();
  });

  test('keeps control messages in the P0 lane declaration', () => {
    const p0Types = AGENT_MESSAGE_CATALOG
      .filter(route => route.priority === 'P0')
      .map(route => route.cc_type);

    expect(p0Types).toEqual(expect.arrayContaining([
      'ping',
      'cancel_generation',
      'tool_approval_response',
      'question_answer',
      'terminal_input',
      'terminal_cancel',
      'permission_response',
    ]));
  });
});
