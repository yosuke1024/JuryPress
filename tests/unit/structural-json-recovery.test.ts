import { describe, expect, it } from 'vitest';
import {
  parseWithStructuralRecovery,
  strictParse,
  unwrapWholeResponseFence
} from '../../src/lib/evaluation/llm-transport';

/**
 * Recovery from a response that is complete except for its closing brackets.
 *
 * The rule these tests pin down is narrow on purpose: close what is open, never supply what is
 * missing. Everything that would require guessing at content has to stay unparsed, because a
 * response the validator never sees is a failure a human investigates — while a response quietly
 * completed with invented structure is a failure nobody ever sees.
 */
describe('structural JSON recovery', () => {
  it('leaves a valid document alone and reports no repair', () => {
    const { value, recovery, fenceUnwrapped } = parseWithStructuralRecovery('{"a":[1,2],"b":"x"}');
    expect(value).toEqual({ a: [1, 2], b: 'x' });
    expect(recovery).toBeNull();
    expect(fenceUnwrapped).toBe(false);
  });

  it('closes a document that ends one bracket short', () => {
    const { value, recovery, fenceUnwrapped } = parseWithStructuralRecovery('{"judges":[{"id":"alex"}]');
    expect(value).toEqual({ judges: [{ id: 'alex' }] });
    expect(recovery).toEqual({ appended: '}' });
    expect(fenceUnwrapped).toBe(false);
  });

  it('closes several levels in the order the open containers demand', () => {
    const { value, recovery } = parseWithStructuralRecovery('{"a":{"b":["c"');
    expect(recovery).toEqual({ appended: ']}}' });
    expect(value).toEqual({ a: { b: ['c'] } });
  });

  it('refuses a string cut in half, because no bracket restores lost text', () => {
    expect(parseWithStructuralRecovery('{"verdict":"the jury conclu').value).toBeNull();
  });

  it('refuses a promised value that never arrived', () => {
    expect(parseWithStructuralRecovery('{"a":1,').value).toBeNull();
    expect(parseWithStructuralRecovery('{"a":').value).toBeNull();
  });

  it('refuses a number or literal that may itself be truncated', () => {
    // `1` could have been `12`, and `tru` is not `true` yet. Both are content, not structure.
    expect(parseWithStructuralRecovery('{"score":1').value).toBeNull();
    expect(parseWithStructuralRecovery('{"ok":tru').value).toBeNull();
  });

  it('refuses to invent an empty container', () => {
    // `{"a":{` was going to hold something. Closing it asserts that it was empty.
    expect(parseWithStructuralRecovery('{"a":{').value).toBeNull();
  });

  it('refuses a mismatched document, which is malformed rather than truncated', () => {
    expect(parseWithStructuralRecovery('{"a":[1}').value).toBeNull();
  });

  it('is not fooled by brackets and escapes inside strings', () => {
    const raw = '{"note":"a } and a ] and an escaped \\" quote"';
    const { value, recovery } = parseWithStructuralRecovery(raw);
    expect(recovery).toEqual({ appended: '}' });
    expect((value as any).note).toBe('a } and a ] and an escaped " quote');
  });

  it('does not close a document that is already complete but followed by prose', () => {
    // Trailing commentary is not truncation; appending brackets cannot make it parse.
    expect(parseWithStructuralRecovery('{"a":1}\n\nHope this helps!').value).toBeNull();
  });

  it('recovers the production response that was excluded on 2026-08-01', () => {
    // The shape that failed: minified, structurally complete to the last field, one `}` short.
    // `stop_reason` was `end_turn` and no fence was present — the model simply stopped early.
    const article = {
      schema_version: '3.0.0',
      product: { name: 'KnowAct-GUIClaw' },
      judges: ['alex', 'david', 'lisa', 'sarah', 'marcus'].map(id => ({
        judge_id: id,
        criteria: Array.from({ length: 6 }, (_, i) => ({ criterion_id: `c${i}`, score: 3 }))
      }))
    };
    const truncated = JSON.stringify(article).slice(0, -1);
    expect(strictParse(truncated)).toBeNull();

    const { value, recovery } = parseWithStructuralRecovery(truncated);
    expect(recovery).toEqual({ appended: '}' });
    expect(value).toEqual(article);
  });

  it('closes a response that stopped early, leaving the shortfall for the validator', () => {
    // Structural completeness is not content completeness. Three judges close as cleanly as
    // five, and this layer must not be the one that decides an article is unfinished.
    const partial = '{"schema_version":"3.0.0","judges":[{"judge_id":"alex"},{"judge_id":"david"}]';
    const { value, recovery } = parseWithStructuralRecovery(partial);
    expect(recovery).toEqual({ appended: '}' });
    expect((value as any).judges).toHaveLength(2);
  });
});

/**
 * Reading a document out of a markdown fence that wraps the whole response.
 *
 * The rule is as narrow as the one above: remove markup, never discard anything the model wrote.
 * A fence is markup only when it is the first and the last thing in the response. The moment
 * there is prose outside it, taking the document out means choosing which part of the answer
 * counts — and that response has to stay unparsed, where a human will see it.
 */
describe('whole-response fence unwrap', () => {
  const FENCE = '```';
  const fencedArticle = () => {
    const article = {
      schema_version: '3.0.0',
      product: { name: 'harness-leaderboard' },
      article: { headline: 'A leaderboard that shows its work' },
      judges: ['alex', 'david', 'lisa', 'sarah', 'marcus'].map(id => ({
        judge_id: id,
        criteria: Array.from({ length: 6 }, (_, i) => ({ criterion_id: `c${i}`, score: 3 }))
      }))
    };
    return { article, raw: `${FENCE}json\n${JSON.stringify(article, null, 2)}\n${FENCE}` };
  };

  it('recovers the production response that was excluded on 2026-12-03', () => {
    // The shape that failed: a pretty-printed, complete document between a ```json line and a
    // closing fence, with nothing before or after — from a model told not to fence.
    const { article, raw } = fencedArticle();
    expect(strictParse(raw)).toBeNull();

    const { value, recovery, fenceUnwrapped } = parseWithStructuralRecovery(raw);
    expect(value).toEqual(article);
    expect(fenceUnwrapped).toBe(true);
    expect(recovery).toBeNull();
  });

  it('accepts the fence with or without a json tag, in any letter case, and with stray whitespace', () => {
    for (const raw of [
      `${FENCE}json\n{"a":1}\n${FENCE}`,
      `${FENCE}\n{"a":1}\n${FENCE}`,
      `${FENCE}JSON\n{"a":1}\n${FENCE}`,
      `${FENCE}json  \r\n{"a":1}\r\n${FENCE}`,
      `\n\n  ${FENCE}json\n{"a":1}\n${FENCE}\n\n`,
      `${FENCE}json\n{"a":1}${FENCE}`
    ]) {
      expect(parseWithStructuralRecovery(raw), raw).toEqual({
        value: { a: 1 }, recovery: null, fenceUnwrapped: true
      });
    }
  });

  it('does not unwrap a fence that has prose before it', () => {
    const raw = `Here is the review:\n${FENCE}json\n{"a":1}\n${FENCE}`;
    expect(unwrapWholeResponseFence(raw)).toBeNull();
    expect(parseWithStructuralRecovery(raw)).toEqual({ value: null, recovery: null, fenceUnwrapped: false });
  });

  it('does not unwrap a fence that has prose after it', () => {
    const raw = `${FENCE}json\n{"a":1}\n${FENCE}\nHope this helps!`;
    expect(unwrapWholeResponseFence(raw)).toBeNull();
    expect(parseWithStructuralRecovery(raw)).toEqual({ value: null, recovery: null, fenceUnwrapped: false });
  });

  it('does not pick one document out of two fenced blocks', () => {
    // It begins and ends with a fence, so the wrapper comes off — and what is left is not one
    // JSON document, so nothing is parsed. Neither block is preferred over the other.
    const raw = `${FENCE}json\n{"a":1}\n${FENCE}\n${FENCE}json\n{"b":2}\n${FENCE}`;
    expect(parseWithStructuralRecovery(raw)).toEqual({ value: null, recovery: null, fenceUnwrapped: false });
  });

  it('does not unwrap a fence tagged as anything other than json', () => {
    for (const tag of ['javascript', 'json5', 'text', 'python', '`json']) {
      const raw = `${FENCE}${tag}\n{"a":1}\n${FENCE}`;
      expect(unwrapWholeResponseFence(raw), tag).toBeNull();
      expect(parseWithStructuralRecovery(raw).value, tag).toBeNull();
    }
  });

  it('does not unwrap an opening fence that was never closed', () => {
    // A response cut off inside the fence. There is no closing marker to remove, so this is a
    // truncated answer rather than a wrapped one, and it is not this rule's to rescue.
    const raw = `${FENCE}json\n{"a":1}`;
    expect(unwrapWholeResponseFence(raw)).toBeNull();
    expect(parseWithStructuralRecovery(raw).value).toBeNull();
  });

  it('gives what is inside the fence a strict parse and no further help', () => {
    // The two recoveries are not combined: a fenced document one bracket short stays unparsed.
    expect(parseWithStructuralRecovery(`${FENCE}json\n{"a":[1,2]\n${FENCE}`))
      .toEqual({ value: null, recovery: null, fenceUnwrapped: false });
    expect(parseWithStructuralRecovery(`${FENCE}json\nnot json at all\n${FENCE}`).value).toBeNull();
    expect(parseWithStructuralRecovery(`${FENCE}json\n{"a":1} trailing\n${FENCE}`).value).toBeNull();
  });

  it('treats a fence with nothing in it as no document', () => {
    for (const raw of [`${FENCE}json\n${FENCE}`, `${FENCE}\n${FENCE}`, FENCE, `${FENCE}${FENCE}`, `${FENCE}json`]) {
      expect(parseWithStructuralRecovery(raw), raw).toEqual({ value: null, recovery: null, fenceUnwrapped: false });
    }
  });

  it('is not confused by fence markers inside the document', () => {
    // A review can quote a code sample. Backticks inside a JSON string are content, and only
    // the outermost pair of fences is the wrapper.
    const article = { usage: `Run it with ${FENCE}bash\nnpx tool\n${FENCE} and read the output.`, tail: FENCE };
    const raw = `${FENCE}json\n${JSON.stringify(article, null, 2)}\n${FENCE}`;
    const { value, fenceUnwrapped } = parseWithStructuralRecovery(raw);
    expect(value).toEqual(article);
    expect(fenceUnwrapped).toBe(true);
  });

  it('leaves an unfenced document whose text merely starts or ends with backticks alone', () => {
    // Valid JSON never reaches the unwrap at all: the strict parse wins first.
    const raw = JSON.stringify(`${FENCE}json\n{"a":1}\n${FENCE}`);
    expect(parseWithStructuralRecovery(raw)).toEqual({
      value: `${FENCE}json\n{"a":1}\n${FENCE}`, recovery: null, fenceUnwrapped: false
    });
  });

  it('removes nothing but the fence markers, the tag and the whitespace around them', () => {
    // The property that makes the unwrap safe, stated directly: put the wrapper back around
    // what was returned and the response is the same, give or take whitespace.
    const { raw } = fencedArticle();
    const inner = unwrapWholeResponseFence(raw)!;
    expect(raw).toBe(`${FENCE}json\n${inner}${FENCE}`);
    expect(raw.includes(inner)).toBe(true);
  });
});
