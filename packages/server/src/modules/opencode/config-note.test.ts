import { describe, expect, test } from 'vitest';
import { addInstruction } from './config-note.ts';

const path = 'C:\\Users\\Ana\\notes\\primum.md';
const quoted = JSON.stringify(path);

function added(text: string, target = path): string {
  const edit = addInstruction(text, target);
  if (edit.kind !== 'added') throw new Error(`expected added, got ${JSON.stringify(edit)}`);
  const result = edit.text;
  expect(addInstruction(result, target)).toEqual({ kind: 'present' });
  if (text.trim() !== '') {
    const inserted = result.length - text.length;
    let common = 0;
    while (text[common] === result[common]) common++;
    expect(result.slice(0, common) + result.slice(common + inserted)).toBe(text);
    expect(inserted).toBeGreaterThan(0);
  }
  return result;
}

const problem = (text: string): string => {
  const edit = addInstruction(text, path);
  if (edit.kind !== 'unreadable') throw new Error(`expected unreadable, got ${JSON.stringify(edit)}`);
  return edit.problem;
};

describe('adding an instruction to the OpenCode config', () => {
  test('writes a new file for empty or blank text', () => {
    expect(added('')).toBe(`{\n  "instructions": [${quoted}]\n}\n`);
    expect(added('  \n')).toBe(`{\n  "instructions": [${quoted}]\n}\n`);
    expect(added('\r\n')).toBe(`{\r\n  "instructions": [${quoted}]\r\n}\r\n`);
    expect(added('\uFEFF')).toBe(`\uFEFF{\n  "instructions": [${quoted}]\n}\n`);
  });

  test('adds the member at the end of a multi-line object, with the indent of the last member', () => {
    const text = '{\n    "model": "x",\n    "theme": "dark"\n}\n';
    expect(added(text)).toBe(`{\n    "model": "x",\n    "theme": "dark",\n    "instructions": [${quoted}]\n}\n`);
  });

  test('indents with a tab when the last member does', () => {
    expect(added('{\n\t"a": 1\n}')).toBe(`{\n\t"a": 1,\n\t"instructions": [${quoted}]\n}`);
  });

  test('adds the member to a one-line object', () => {
    expect(added('{"a": 1}')).toBe(`{"a": 1, "instructions": [${quoted}]}`);
    expect(added('{ "a": [1, 2] }')).toBe(`{ "a": [1, 2], "instructions": [${quoted}] }`);
  });

  test('adds the member after the value of a last member that spans lines', () => {
    const text = '{\n  "a": {\n    "b": 1\n  }\n}';
    expect(added(text)).toBe(`{\n  "a": {\n    "b": 1\n  },\n  "instructions": [${quoted}]\n}`);
  });

  test('puts the member of an empty object on its own line with two spaces', () => {
    expect(added('{}')).toBe(`{\n  "instructions": [${quoted}]\n}`);
    expect(added('{\n}')).toBe(`{\n  "instructions": [${quoted}]\n}`);
    expect(added('{ }\n')).toBe(`{\n  "instructions": [${quoted}]\n }\n`);
  });

  test('keeps line and block comments where they are', () => {
    const text = `// global config
{
  /* the model */
  "model": "x", // keep me
  "theme": "dark" /* tail */
  // last words
}
// end
`;
    expect(added(text)).toBe(`// global config
{
  /* the model */
  "model": "x", // keep me
  "theme": "dark",
  "instructions": [${quoted}] /* tail */
  // last words
}
// end
`);
  });

  test('keeps a comment inside an empty object', () => {
    expect(added('{ // nothing yet\n}')).toBe(`{\n  "instructions": [${quoted}] // nothing yet\n}`);
    expect(added('{ /* none */ }')).toBe(`{\n  "instructions": [${quoted}]\n /* none */ }`);
  });

  test('keeps a trailing comma after the new member and after the new element', () => {
    expect(added('{\n  "a": 1,\n}')).toBe(`{\n  "a": 1,\n  "instructions": [${quoted}],\n}`);
    expect(added('{\n  "instructions": [\n    "a.md",\n  ],\n}')).toBe(`{\n  "instructions": [\n    "a.md",\n    ${quoted},\n  ],\n}`);
    expect(added('{"instructions": ["a.md",]}')).toBe(`{"instructions": ["a.md", ${quoted},]}`);
  });

  test('appends to a one-line instructions array', () => {
    expect(added('{ "instructions": ["a.md"] }')).toBe(`{ "instructions": ["a.md", ${quoted}] }`);
    expect(added('{ "instructions": ["a.md", "b.md"], "x": 1 }')).toBe(`{ "instructions": ["a.md", "b.md", ${quoted}], "x": 1 }`);
  });

  test('appends to a multi-line instructions array with the indent of the last element', () => {
    const text = '{\n  "instructions": [\n    "a.md",\n    "b/*.md"\n  ],\n  "x": 1\n}\n';
    expect(added(text)).toBe(`{\n  "instructions": [\n    "a.md",\n    "b/*.md",\n    ${quoted}\n  ],\n  "x": 1\n}\n`);
  });

  test('appends to an array whose first element shares the line of the bracket but the last does not', () => {
    expect(added('{"instructions": ["a.md",\n             "b.md"]}')).toBe(`{"instructions": ["a.md",\n             "b.md",\n             ${quoted}]}`);
  });

  test('fills an empty instructions array', () => {
    expect(added('{ "instructions": [] }')).toBe(`{ "instructions": [${quoted}] }`);
    expect(added('{\n  "instructions": []\n}')).toBe(`{\n  "instructions": [${quoted}]\n}`);
  });

  test('reports a path that is already there, however the file is written', () => {
    expect(addInstruction(`{"instructions": ["a.md", ${quoted}]}`, path)).toEqual({ kind: 'present' });
    expect(addInstruction(`{ // c\n  "instructions": [ /* c */ ${quoted},\n ]}`, path)).toEqual({ kind: 'present' });
    expect(addInstruction(`{"instr\\u0075ctions": [${JSON.stringify(path).replaceAll('\\\\', '\\u005c')}]}`, path)).toEqual({ kind: 'present' });
  });

  test('does not take a nested or similar key for the top-level one', () => {
    expect(added('{"a": {"instructions": ["x"]}}')).toBe(`{"a": {"instructions": ["x"]}, "instructions": [${quoted}]}`);
    expect(added('{"Instructions": 1, "instruction": 2}')).toBe(`{"Instructions": 1, "instruction": 2, "instructions": [${quoted}]}`);
    expect(addInstruction(`{"a": {"instructions": [${quoted}]}}`, path).kind).toBe('added');
  });

  test('keeps a leading BOM', () => {
    expect(added('\uFEFF{\n  "a": 1\n}')).toBe(`\uFEFF{\n  "a": 1,\n  "instructions": [${quoted}]\n}`);
    expect(added('\uFEFF// c\n{}')).toBe(`\uFEFF// c\n{\n  "instructions": [${quoted}]\n}`);
  });

  test('uses CRLF when the file does', () => {
    expect(added('{\r\n  "a": 1\r\n}\r\n')).toBe(`{\r\n  "a": 1,\r\n  "instructions": [${quoted}]\r\n}\r\n`);
    expect(added('{\r\n  "instructions": [\r\n    "a.md"\r\n  ]\r\n}')).toBe(`{\r\n  "instructions": [\r\n    "a.md",\r\n    ${quoted}\r\n  ]\r\n}`);
    expect(added('{\r\n}')).toBe(`{\r\n  "instructions": [${quoted}]\r\n}`);
  });

  test('writes a path with backslashes, a space and a letter such as ç', () => {
    const odd = 'C:\\Users\\Guilherme Lourenço\\My Notes\\açaí "x".md';
    const result = added('{\n  "a": 1\n}', odd);
    expect(result).toBe(`{\n  "a": 1,\n  "instructions": [${JSON.stringify(odd)}]\n}`);
    expect(result).toContain('Guilherme Lourenço\\\\My Notes\\\\açaí \\"x\\".md');
    expect(JSON.parse(result).instructions).toEqual([odd]);
  });

  test('reads every JSON value and escape', () => {
    const text = '{"a": [1, -2.5e+3, 0, true, false, null, "q\\"\\\\\\/\\b\\f\\n\\r\\t\\u00e7", {}, [[]]], "b": {"c": null}}';
    expect(added(text)).toBe(text.slice(0, -1) + `, "instructions": [${quoted}]}`);
  });

  test('reads a string with a } or a // inside', () => {
    const text = '{"a": "} // not a comment /* nor this */", "b": 1}';
    expect(added(text)).toBe(text.slice(0, -1) + `, "instructions": [${quoted}]}`);
  });

  test('refuses instructions that is not a list', () => {
    expect(problem('{\n  "instructions": "a.md"\n}')).toBe('line 2: instructions must be a list');
    expect(problem('{"instructions": null}')).toBe('line 1: instructions must be a list');
    expect(problem('{"instructions": {}}')).toBe('line 1: instructions must be a list');
  });

  test('refuses two top-level instructions keys', () => {
    expect(problem('{\n  "instructions": [],\n  "instructions": []\n}')).toBe('line 3: instructions appears twice');
  });

  test('refuses a file with a missing comma and names the line', () => {
    expect(problem('{\n  "a": 1\n  "b": 2\n}')).toBe('line 2: a comma or } is missing');
    expect(problem('{\n  "a": [1\n  2]\n}')).toBe('line 2: a comma or ] is missing');
  });

  test('refuses a string that is not closed', () => {
    expect(problem('{\n  "a": "oops\n}')).toBe('line 2: a string is not closed');
    expect(problem('{"a": "oops')).toBe('line 1: a string is not closed');
  });

  test('refuses a block comment that is not closed', () => {
    expect(problem('{\n  /* start\n  "a": 1\n}')).toBe('line 2: a /* comment is not closed');
  });

  test('refuses text after the object', () => {
    expect(problem('{}\n{}')).toBe('line 2: there is text after the closing }');
    expect(problem('{"a": 1} x')).toBe('line 1: there is text after the closing }');
  });

  test('refuses a top level that is not an object, and a file with no object', () => {
    expect(problem('[1, 2]')).toBe('line 1: the top level must be an object');
    expect(problem('\n"text"')).toBe('line 2: the top level must be an object');
    expect(problem('// only a comment\n')).toBe('line 2: the file holds no object');
  });

  test('refuses an object or array that is not closed', () => {
    expect(problem('{\n  "a": 1,')).toBe('line 1: a { is not closed');
    expect(problem('{"a": [1, 2')).toBe('line 1: a [ is not closed');
  });

  test('refuses other broken syntax', () => {
    expect(problem('{"a" 1}')).toBe('line 1: a colon is missing');
    expect(problem('{a: 1}')).toBe('line 1: a property name in quotes is expected');
    expect(problem("{'a': 1}")).toBe('line 1: a property name in quotes is expected');
    expect(problem('{"a": }')).toBe('line 1: a value is expected, not "}"');
    expect(problem('{"a": [,]}')).toBe('line 1: a value is expected, not ","');
    expect(problem('{"a": tru}')).toBe('line 1: a value is expected, not "t"');
    expect(problem('{"a": 01}')).toBe('line 1: a comma or } is missing');
    expect(problem('{"a": .5}')).toBe('line 1: a value is expected, not "."');
    expect(problem('{"a": "\\x"}')).toBe('line 1: a string has a bad escape');
    expect(problem('{"a": "\\u12"}')).toBe('line 1: a string has a bad escape');
    expect(problem('{"a": "tab\there"}')).toBe('line 1: a string holds a raw control character');
    expect(problem('{"a": 1} / {}')).toBe('line 1: a / must start a comment');
    expect(problem('{\n"a": 1,\n\uFEFF"b": 2}')).toBe('line 3: a property name in quotes is expected');
    expect(problem(`{"a": ${'['.repeat(300)}`)).toBe('line 1: the values are nested too deeply');
  });
});
