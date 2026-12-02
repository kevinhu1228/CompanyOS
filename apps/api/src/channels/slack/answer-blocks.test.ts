import { describe, expect, test } from 'bun:test';
import {
  SLACK_LIMITS,
  renderAnswerBlocks,
  type RenderOptions,
  type RenderedAnswer,
  type SlackBlock,
} from './answer-blocks';

type Json = Record<string, unknown>;

// ── Structural validator ─────────────────────────────────────────────────────
// Every renderer case runs through this: the shapes Slack's `blocks.validate`
// rejects a whole message for.

const BLOCK_TYPES = new Set(['header', 'rich_text', 'table', 'divider', 'image', 'context']);
const RICH_CONTAINERS = new Set(['rich_text_section', 'rich_text_list', 'rich_text_quote', 'rich_text_preformatted']);
const RICH_LEAVES = new Set(['text', 'link', 'emoji', 'user', 'channel', 'usergroup', 'broadcast', 'date']);

function fail(path: string, why: string): never {
  throw new Error(`invalid block shape at ${path}: ${why}`);
}

function checkTextObject(obj: Json, path: string, max: number = SLACK_LIMITS.sectionText): void {
  if (obj.type !== 'plain_text' && obj.type !== 'mrkdwn') fail(path, `text object type ${String(obj.type)}`);
  if (typeof obj.text !== 'string' || !obj.text.length) fail(path, 'empty text object');
  if (obj.text.length > max) fail(path, `text ${obj.text.length} > ${max}`);
}

function checkLeaf(el: Json, path: string): void {
  if (!RICH_LEAVES.has(String(el.type))) fail(path, `unknown rich text element ${String(el.type)}`);
  if (el.type === 'text' && (typeof el.text !== 'string' || !el.text.length)) fail(path, 'empty text element');
  if (el.type === 'link' && (typeof el.url !== 'string' || !/^(https?:\/\/|mailto:)/.test(el.url))) fail(path, 'bad link url');
  if (el.type === 'link' && 'text' in el && (typeof el.text !== 'string' || !el.text.length)) fail(path, 'empty link text');
  if (el.type === 'emoji' && (typeof el.name !== 'string' || !el.name.length)) fail(path, 'empty emoji name');
}

function checkRichText(block: Json, path: string): void {
  const elements = block.elements;
  if (!Array.isArray(elements) || !elements.length) fail(path, 'rich_text without elements');
  elements.forEach((c: Json, i) => {
    const p = `${path}.elements[${i}]`;
    if (!RICH_CONTAINERS.has(String(c.type))) fail(p, `unknown rich text container ${String(c.type)}`);
    if (!Array.isArray(c.elements) || !c.elements.length) fail(p, 'empty container');
    if (c.type === 'rich_text_list') {
      if (c.style !== 'bullet' && c.style !== 'ordered') fail(p, `list style ${String(c.style)}`);
      if (c.indent !== undefined && (typeof c.indent !== 'number' || c.indent < 0 || c.indent > SLACK_LIMITS.listIndent)) {
        fail(p, `indent ${String(c.indent)}`);
      }
      if (c.offset !== undefined && (typeof c.offset !== 'number' || c.offset < 1)) fail(p, `offset ${String(c.offset)}`);
      (c.elements as Json[]).forEach((item, j) => {
        if (item.type !== 'rich_text_section') fail(`${p}.elements[${j}]`, 'list item is not a section');
        if (!Array.isArray(item.elements) || !item.elements.length) fail(`${p}.elements[${j}]`, 'empty list item');
        (item.elements as Json[]).forEach((el, k) => checkLeaf(el, `${p}.elements[${j}].elements[${k}]`));
      });
    } else {
      (c.elements as Json[]).forEach((el, k) => checkLeaf(el, `${p}.elements[${k}]`));
    }
  });
}

function checkTable(block: Json, path: string): void {
  const rows = block.rows as Json[][];
  if (!Array.isArray(rows) || !rows.length) fail(path, 'table without rows');
  if (rows.length > SLACK_LIMITS.tableRows) fail(path, `${rows.length} rows`);
  rows.forEach((row, i) => {
    if (!Array.isArray(row) || !row.length) fail(`${path}.rows[${i}]`, 'empty row');
    if (row.length > SLACK_LIMITS.tableColumns) fail(`${path}.rows[${i}]`, `${row.length} cells`);
    if (row.length !== rows[0]!.length) fail(`${path}.rows[${i}]`, 'ragged row');
    row.forEach((cell, j) => {
      const p = `${path}.rows[${i}][${j}]`;
      if (cell.type === 'raw_text') {
        if (typeof cell.text !== 'string' || !cell.text.length) fail(p, 'empty raw_text cell');
      } else if (cell.type === 'rich_text') {
        checkRichText(cell, p);
      } else {
        fail(p, `cell type ${String(cell.type)}`);
      }
    });
  });
  const settings = block.column_settings;
  if (settings !== undefined) {
    if (!Array.isArray(settings) || settings.length > SLACK_LIMITS.tableColumns) fail(path, 'column_settings');
    settings.forEach((s, i) => {
      if (typeof s !== 'object' || s === null || Array.isArray(s)) fail(`${path}.column_settings[${i}]`, 'not an object');
      const align = (s as Json).align;
      if (align !== undefined && align !== 'left' && align !== 'center' && align !== 'right') {
        fail(`${path}.column_settings[${i}]`, `align ${String(align)}`);
      }
    });
  }
}

function validateBlocks(blocks: SlackBlock[], maxBlocks: number = SLACK_LIMITS.messageBlocks): void {
  if (blocks.length > maxBlocks) fail('blocks', `${blocks.length} > ${maxBlocks}`);
  const json = JSON.stringify(blocks).length;
  if (json > SLACK_LIMITS.blocksJson) fail('blocks', `${json} characters of JSON`);
  blocks.forEach((b, i) => {
    const path = `blocks[${i}]`;
    if (!BLOCK_TYPES.has(String(b.type))) fail(path, `unknown block type ${String(b.type)}`);
    switch (b.type) {
      case 'header': {
        const t = b.text as Json;
        if (t?.type !== 'plain_text') fail(path, 'header text is not plain_text');
        checkTextObject(t, `${path}.text`, SLACK_LIMITS.headerText);
        break;
      }
      case 'rich_text':
        checkRichText(b, path);
        break;
      case 'table':
        checkTable(b, path);
        break;
      case 'image':
        if (typeof b.image_url !== 'string' || !b.image_url.startsWith('https://')) fail(path, 'image_url');
        if (typeof b.alt_text !== 'string' || !b.alt_text.length || b.alt_text.length > SLACK_LIMITS.imageAltText) {
          fail(path, 'alt_text');
        }
        break;
      case 'context': {
        const els = b.elements as Json[];
        if (!Array.isArray(els) || !els.length || els.length > SLACK_LIMITS.contextElements) fail(path, 'context elements');
        els.forEach((e, j) => checkTextObject(e, `${path}.elements[${j}]`));
        break;
      }
      case 'divider':
        break;
    }
  });
  if (blocks[0]?.type === 'divider' || blocks[blocks.length - 1]?.type === 'divider') fail('blocks', 'leading/trailing divider');
  for (let i = 1; i < blocks.length; i++) {
    if (blocks[i]!.type === 'divider' && blocks[i - 1]!.type === 'divider') fail(`blocks[${i}]`, 'duplicate divider');
  }
}

/** Render and validate the shape: every case below goes through here. */
function render(markdown: string, opts: RenderOptions = {}): RenderedAnswer {
  const out = renderAnswerBlocks(markdown, opts);
  validateBlocks(out.blocks, opts.maxBlocks ?? SLACK_LIMITS.messageBlocks);
  return out;
}

const only = (markdown: string, opts?: RenderOptions) => {
  const { blocks } = render(markdown, opts);
  expect(blocks).toHaveLength(1);
  return blocks[0]!;
};

/** The elements of the first rich_text_section of a one-block answer. */
const sectionOf = (markdown: string, opts?: RenderOptions) => {
  const block = only(markdown, opts);
  expect(block.type).toBe('rich_text');
  const first = (block.elements as Json[])[0]!;
  expect(first.type).toBe('rich_text_section');
  return first.elements as Json[];
};

const t = (text: string, style?: Json) => (style ? { type: 'text', text, style } : { type: 'text', text });

// ── Headings ─────────────────────────────────────────────────────────────────

describe('headings', () => {
  test('H1 and H2 become header blocks', () => {
    const { blocks } = render('# Title\n\n## Sub');
    expect(blocks).toEqual([
      { type: 'header', text: { type: 'plain_text', text: 'Title', emoji: true } },
      { type: 'header', text: { type: 'plain_text', text: 'Sub', emoji: true } },
    ]);
  });

  test('header text is plain: inline markup and Slack tokens read as labels', () => {
    const { blocks } = render('# **Q3** `plan` for <@U123|sam> and [docs](https://x.com)');
    expect((blocks[0]!.text as Json).text).toBe('Q3 plan for @sam and docs');
  });

  test('H3 becomes a bold lead line merged with the next paragraph', () => {
    expect(sectionOf('### Status\nAll green.')).toEqual([t('Status', { bold: true }), t('\nAll green.')]);
  });

  test('H4 with nothing after it is a bold line on its own', () => {
    expect(sectionOf('#### Alone')).toEqual([t('Alone', { bold: true })]);
  });

  test('H3 before a list stands alone; the list is its own block', () => {
    const { blocks } = render('### Steps\n- a\n- b');
    expect(blocks).toHaveLength(2);
    expect((blocks[0]!.elements as Json[])[0]).toEqual({ type: 'rich_text_section', elements: [t('Steps', { bold: true })] });
    expect(((blocks[1]!.elements as Json[])[0] as Json).type).toBe('rich_text_list');
  });

  test('an H1 over 150 characters becomes a bold lead line, not a header', () => {
    const long = 'x'.repeat(160);
    const els = sectionOf(`# ${long}\nnext`);
    expect(els).toEqual([t(long, { bold: true }), t('\nnext')]);
  });

  test('an H1 of exactly 150 characters is still a header', () => {
    const { blocks } = render(`# ${'y'.repeat(150)}`);
    expect(blocks[0]!.type).toBe('header');
  });
});

// ── Paragraphs ───────────────────────────────────────────────────────────────

describe('paragraphs', () => {
  test('a plain one-liner renders exactly one rich_text block', () => {
    expect(render('Just a plain line.').blocks).toEqual([
      { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [t('Just a plain line.')] }] },
    ]);
  });

  test('consecutive paragraphs merge into one block joined by a blank line', () => {
    expect(sectionOf('one\n\ntwo\n\nthree')).toEqual([t('one\n\ntwo\n\nthree')]);
  });

  test('a single newline stays a line break', () => {
    expect(sectionOf('**Owner:** sam\n**Due:** Friday')).toEqual([
      t('Owner:', { bold: true }),
      t(' sam\n'),
      t('Due:', { bold: true }),
      t(' Friday'),
    ]);
  });

  test('empty and whitespace-only input render no blocks', () => {
    expect(render('')).toEqual({ blocks: [], truncated: false });
    expect(render('  \n\n \t ')).toEqual({ blocks: [], truncated: false });
  });

  test('a non-string input renders no blocks instead of throwing', () => {
    expect(renderAnswerBlocks(null as unknown as string)).toEqual({ blocks: [], truncated: false });
    expect(renderAnswerBlocks(42 as unknown as string)).toEqual({ blocks: [], truncated: false });
  });

  test('CRLF line endings read as LF', () => {
    expect(sectionOf('a\r\nb\r\n\r\nc')).toEqual([t('a\nb\n\nc')]);
  });

  test('a trailing link definition does not mark the answer truncated', () => {
    const out = render('See [docs][1].\n\n[1]: https://x.com/docs', { maxChars: 9 });
    expect(out.truncated).toBe(false);
  });
});

// ── Inline styles ────────────────────────────────────────────────────────────

describe('inline styles', () => {
  test('*x* is bold, _x_ italic, **x** bold, ~~x~~ strike', () => {
    expect(sectionOf('*a* _b_ **c** ~~d~~')).toEqual([
      t('a', { bold: true }),
      t(' '),
      t('b', { italic: true }),
      t(' '),
      t('c', { bold: true }),
      t(' '),
      t('d', { strike: true }),
    ]);
  });

  test('nested styles combine', () => {
    expect(sectionOf('**bold _both_**')).toEqual([t('bold ', { bold: true }), t('both', { bold: true, italic: true })]);
  });

  test('inline code is code-styled and its text stays raw', () => {
    expect(sectionOf('run `a &amp; <@U1> **x**` now')).toEqual([
      t('run '),
      t('a &amp; <@U1> **x**', { code: true }),
      t(' now'),
    ]);
  });

  test('HTML entities in text are decoded', () => {
    expect(sectionOf('a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39;')).toEqual([t('a & b <c> "d" \'e\'')]);
  });

  test('markdown links become link elements with a label', () => {
    expect(sectionOf('see [the docs](https://x.com/a_b?c=1&d=2)')).toEqual([
      t('see '),
      { type: 'link', url: 'https://x.com/a_b?c=1&d=2', text: 'the docs' },
    ]);
  });

  test('a bold link keeps its style', () => {
    expect(sectionOf('**[x](https://x.com)**')).toEqual([{ type: 'link', url: 'https://x.com', text: 'x', style: { bold: true } }]);
  });

  test('a bare URL autolinks without a duplicate label', () => {
    expect(sectionOf('go to https://x.com/a now')).toEqual([t('go to '), { type: 'link', url: 'https://x.com/a' }, t(' now')]);
  });

  test('a relative link reads as its label', () => {
    expect(sectionOf('open [the file](/src/a.ts)')).toEqual([t('open the file')]);
  });

  test('<br> in text is a line break', () => {
    expect(sectionOf('a<br>b')).toEqual([t('a\nb')]);
  });

  test('an HTML block loses every tag, also one that a single pass would leave', () => {
    const out = JSON.stringify(render('<div>\n<<a>script>alert(1)<</a>/script>\n</div>').blocks);
    expect(out).not.toMatch(/<\/?[a-z]/i);
    expect(out).toContain('alert(1)');
  });
});

// ── Slack tokens ─────────────────────────────────────────────────────────────

describe('Slack tokens', () => {
  test('<url|label>, <url> and <mailto:…|label> become links', () => {
    expect(sectionOf('<https://x.com|label> <https://y.com> <mailto:a@b.c|mail>')).toEqual([
      { type: 'link', url: 'https://x.com', text: 'label' },
      t(' '),
      { type: 'link', url: 'https://y.com' },
      t(' '),
      { type: 'link', url: 'mailto:a@b.c', text: 'mail' },
    ]);
  });

  test('a <url|label> with Markdown characters in the URL keeps the URL whole', () => {
    expect(sectionOf('<https://x.com/a_b_c*d|go>')).toEqual([{ type: 'link', url: 'https://x.com/a_b_c*d', text: 'go' }]);
  });

  test('user, channel, broadcast, usergroup and date tokens become their elements', () => {
    expect(
      sectionOf('<@U123|sam> <#C123|general> <!here> <!channel> <!subteam^S1|@team> <!date^1700000000^{date_short}|Nov 14>'),
    ).toEqual([
      { type: 'user', user_id: 'U123' },
      t(' '),
      { type: 'channel', channel_id: 'C123' },
      t(' '),
      { type: 'broadcast', range: 'here' },
      t(' '),
      { type: 'broadcast', range: 'channel' },
      t(' '),
      { type: 'usergroup', usergroup_id: 'S1' },
      t(' '),
      { type: 'date', timestamp: 1700000000, format: '{date_short}', fallback: 'Nov 14' },
    ]);
  });

  test('a date token with a link keeps the url', () => {
    expect(sectionOf('<!date^1700000000^{date}^https://x.com|then>')).toEqual([
      { type: 'date', timestamp: 1700000000, format: '{date}', url: 'https://x.com', fallback: 'then' },
    ]);
  });

  test('an unknown <!command> reads as text', () => {
    expect(sectionOf('<!foo>')).toEqual([t('@foo')]);
  });

  test('tokens inside a bold run stay elements', () => {
    expect(sectionOf('**ping <@U123>**')).toEqual([t('ping ', { bold: true }), { type: 'user', user_id: 'U123' }]);
  });

  test('an unclosed < stays text', () => {
    expect(sectionOf('a < b and <https://x.com no close')).toEqual([
      t('a < b and <'),
      { type: 'link', url: 'https://x.com' },
      t(' no close'),
    ]);
  });
});

// ── Emoji ────────────────────────────────────────────────────────────────────

describe('emoji', () => {
  test(':name: becomes an emoji element', () => {
    expect(sectionOf('done :white_check_mark:')).toEqual([t('done '), { type: 'emoji', name: 'white_check_mark' }]);
  });

  test('a time like 10:30:00 stays text', () => {
    expect(sectionOf('at 10:30:00 sharp')).toEqual([t('at 10:30:00 sharp')]);
  });

  test('a name with no letter (:30:) stays text, :+1: is an emoji', () => {
    expect(sectionOf(':30: :+1:')).toEqual([t(':30: '), { type: 'emoji', name: '+1' }]);
  });

  test('adjacent emoji are both converted', () => {
    expect(sectionOf(':fire::fire:')).toEqual([
      { type: 'emoji', name: 'fire' },
      { type: 'emoji', name: 'fire' },
    ]);
  });

  test('a skin tone becomes skin_tone on the emoji', () => {
    expect(sectionOf(':wave::skin-tone-3:')).toEqual([{ type: 'emoji', name: 'wave', skin_tone: 3 }]);
  });

  test('emoji inside code stays text', () => {
    expect(sectionOf('`:smile:`')).toEqual([t(':smile:', { code: true })]);
  });
});

// ── Lists ────────────────────────────────────────────────────────────────────

const lists = (markdown: string) => {
  const block = only(markdown);
  expect(block.type).toBe('rich_text');
  return block.elements as Json[];
};
const item = (...elements: Json[]) => ({ type: 'rich_text_section', elements });

describe('lists', () => {
  test('a bullet list is one rich_text_list', () => {
    expect(lists('- a\n- b')).toEqual([{ type: 'rich_text_list', style: 'bullet', elements: [item(t('a')), item(t('b'))] }]);
  });

  test('a nested list is a run at indent 1, and the outer list resumes after it', () => {
    expect(lists('- a\n  - b\n  - c\n- d')).toEqual([
      { type: 'rich_text_list', style: 'bullet', elements: [item(t('a'))] },
      { type: 'rich_text_list', style: 'bullet', elements: [item(t('b')), item(t('c'))], indent: 1 },
      { type: 'rich_text_list', style: 'bullet', elements: [item(t('d'))] },
    ]);
  });

  test('an ordered list keeps counting after a nested list through offset', () => {
    expect(lists('1. x\n2. y\n   - z\n3. w')).toEqual([
      { type: 'rich_text_list', style: 'ordered', elements: [item(t('x')), item(t('y'))] },
      { type: 'rich_text_list', style: 'bullet', elements: [item(t('z'))], indent: 1 },
      { type: 'rich_text_list', style: 'ordered', elements: [item(t('w'))], offset: 2 },
    ]);
  });

  test('an ordered list starting at 3 has offset 2', () => {
    expect(lists('3. c\n4. d')).toEqual([{ type: 'rich_text_list', style: 'ordered', elements: [item(t('c')), item(t('d'))], offset: 2 }]);
  });

  test('deep nesting caps indent at 8', () => {
    const md = Array.from({ length: 12 }, (_, i) => `${'  '.repeat(i)}- l${i}`).join('\n');
    const runs = lists(md);
    expect(Math.max(...runs.map((r) => (r.indent as number) ?? 0))).toBe(SLACK_LIMITS.listIndent);
  });

  test('task lists mark items ☐ and ☑', () => {
    expect(lists('- [ ] todo\n- [x] done')).toEqual([
      { type: 'rich_text_list', style: 'bullet', elements: [item(t('☐ todo')), item(t('☑ done'))] },
    ]);
  });

  test('inline styles and links inside items are elements', () => {
    expect(lists('- **a** [b](https://b.com)')).toEqual([
      { type: 'rich_text_list', style: 'bullet', elements: [item(t('a', { bold: true }), t(' '), { type: 'link', url: 'https://b.com', text: 'b' })] },
    ]);
  });

  test('a list breaks the paragraph run: text, list, text are three blocks', () => {
    const { blocks } = render('intro\n\n- a\n\noutro');
    expect(blocks.map((b) => ((b.elements as Json[])[0] as Json).type)).toEqual(['rich_text_section', 'rich_text_list', 'rich_text_section']);
  });

  test('a single long list is cut to maxChars at whole items', () => {
    const md = Array.from({ length: 50 }, (_, i) => `- item number ${i}`).join('\n');
    const out = render(md, { maxChars: 100 });
    expect(out.truncated).toBe(true);
    const items = ((out.blocks[0]!.elements as Json[])[0] as Json).elements as Json[];
    expect(items.length).toBeGreaterThan(1);
    expect(items.length).toBeLessThan(50);
  });

  test('a one-item list longer than maxChars is cut inside the item', () => {
    const out = render(`- ${'word '.repeat(100)}`, { maxChars: 50 });
    expect(out.truncated).toBe(true);
    const text = JSON.stringify(out.blocks);
    expect(text).toContain('…');
    expect(text.length).toBeLessThan(400);
  });
});

// ── Quotes ───────────────────────────────────────────────────────────────────

describe('quotes', () => {
  const quote = (markdown: string) => {
    const el = (only(markdown).elements as Json[])[0]!;
    expect(el.type).toBe('rich_text_quote');
    return el.elements as Json[];
  };

  test('a quote is a rich_text_quote with inline elements', () => {
    expect(quote('> hi **there**')).toEqual([t('hi '), t('there', { bold: true })]);
  });

  test('a nested quote is marked › and sits one line below', () => {
    expect(quote('> hi\n> > nested')).toEqual([t('hi\n› nested')]);
  });

  test('lists inside a quote read as bullets and numbers, keeping the start', () => {
    expect(quote('> - a\n> - b')).toEqual([t('• a\n• b')]);
    expect(quote('> 4. d\n> 5. e')).toEqual([t('4. d\n5. e')]);
  });

  test('code inside a quote is code-styled', () => {
    expect(quote('> see\n>\n> ```\n> x\n> ```')).toEqual([t('see\n'), t('x', { code: true })]);
  });
});

// ── Code ─────────────────────────────────────────────────────────────────────

describe('code blocks', () => {
  test('a fenced block with a language is preformatted with that language', () => {
    expect(only('```ts\nconst a = 1;\n```')).toEqual({
      type: 'rich_text',
      elements: [{ type: 'rich_text_preformatted', elements: [t('const a = 1;')], language: 'ts' }],
    });
  });

  test('a fenced block with no language has no language field', () => {
    expect(only('```\nplain\n```')).toEqual({
      type: 'rich_text',
      elements: [{ type: 'rich_text_preformatted', elements: [t('plain')] }],
    });
  });

  test('code keeps Slack tokens, Markdown and entities raw', () => {
    const el = (only('```\n<@U1> **x** <https://a|b> &amp; :smile:\n```').elements as Json[])[0]!;
    expect(el.elements).toEqual([t('<@U1> **x** <https://a|b> &amp; :smile:')]);
  });

  test('an empty code block renders nothing', () => {
    expect(render('```\n\n```').blocks).toEqual([]);
  });

  test('a long code block is cut at a line and marks the answer truncated', () => {
    const code = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(10)}`).join('\n');
    const out = render(`\`\`\`\n${code}\n\`\`\``);
    expect(out.truncated).toBe(true);
    const text = (((out.blocks[0]!.elements as Json[])[0] as Json).elements as Json[])[0]!.text as string;
    expect(text.endsWith('\n…')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(3002);
  });
});

// ── Tables ───────────────────────────────────────────────────────────────────

const raw = (text: string) => ({ type: 'raw_text', text });
const boldCell = (text: string) => ({ type: 'rich_text', elements: [item(t(text, { bold: true }))] });

describe('tables', () => {
  test('a GFM table becomes a table block with a bold header row', () => {
    expect(only('| Name | Team |\n|---|---|\n| sam | core |')).toEqual({
      type: 'table',
      column_settings: [{ align: 'left' }, { align: 'left' }],
      rows: [
        [boldCell('Name'), boldCell('Team')],
        [raw('sam'), raw('core')],
      ],
    });
  });

  test('numeric columns are right-aligned', () => {
    const block = only('| Item | Cost | Share |\n|---|---|---|\n| a | $1,200 | 12% |\n| b | 30 | - |');
    expect(block.column_settings).toEqual([{ align: 'left' }, { align: 'right' }, { align: 'right' }]);
  });

  test('declared alignment wins over the numeric guess', () => {
    const block = only('| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | x |');
    expect(block.column_settings).toEqual([{ align: 'left' }, { align: 'center' }, { align: 'right' }]);
  });

  test('a styled cell is rich_text; an empty cell is a single space', () => {
    const block = only('| a | b |\n|---|---|\n| **x** [y](https://y.com) |  |');
    const row = (block.rows as Json[][])[1]!;
    expect(row[0]).toEqual({
      type: 'rich_text',
      elements: [item(t('x', { bold: true }), t(' '), { type: 'link', url: 'https://y.com', text: 'y' })],
    });
    expect(row[1]).toEqual(raw(' '));
  });

  test('uneven rows are padded to the header width', () => {
    const block = only('| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 |');
    const rows = block.rows as Json[][];
    expect(rows.map((r) => r.length)).toEqual([3, 3, 3]);
    expect(rows[1]).toEqual([raw('1'), raw(' '), raw(' ')]);
  });

  test('long cells wrap', () => {
    const block = only(`| k | v |\n|---|---|\n| a | ${'long text '.repeat(5)} |`);
    expect(block.column_settings).toEqual([{ align: 'left' }, { align: 'left', is_wrapped: true }]);
  });

  test('more than 99 body rows: the first 99 show and a context line counts the rest', () => {
    const md = `| n | v |\n|---|---|\n${Array.from({ length: 120 }, (_, i) => `| r${i} | ${i} |`).join('\n')}`;
    const out = render(md);
    expect(out.truncated).toBe(true);
    expect(out.blocks).toHaveLength(2);
    expect((out.blocks[0]!.rows as unknown[]).length).toBe(SLACK_LIMITS.tableRows);
    expect(out.blocks[1]).toEqual({ type: 'context', elements: [{ type: 'mrkdwn', text: '_21 more rows not shown._' }] });
  });

  test('more than 99 body rows of wide cells: only shown rows count against the table cap', () => {
    const cell = 'x'.repeat(60);
    const md = `| a | b |\n|---|---|\n${Array.from({ length: 200 }, () => `| ${cell} | 1 |`).join('\n')}`;
    const out = render(md);
    expect(out.blocks[0]!.type).toBe('table');
  });

  test('more than 20 columns renders as monospace text', () => {
    const cols = Array.from({ length: 21 }, (_, i) => `c${i}`);
    const md = `| ${cols.join(' | ')} |\n|${'---|'.repeat(21)}\n| ${cols.map((_, i) => i).join(' | ')} |`;
    const block = only(md);
    expect([block].some((b) => b.type === 'table')).toBe(false);
    const pre = (block.elements as Json[])[0]!;
    expect(pre.type).toBe('rich_text_preformatted');
    expect(((pre.elements as Json[])[0]!.text as string).split('\n')[0]).toStartWith('c0  c1');
  });

  test('a second table renders as monospace text', () => {
    const { blocks } = render('| a | b |\n|---|---|\n| 1 | 2 |\n\ntext\n\n| c | d |\n|---|---|\n| 3 | 4 |');
    expect(blocks.map((b) => b.type)).toEqual(['table', 'rich_text', 'rich_text']);
    expect(((blocks[2]!.elements as Json[])[0] as Json).elements).toEqual([t('c  d\n─  ─\n3  4')]);
  });

  test('table: false renders every table as monospace text', () => {
    const { blocks } = render('| a | b |\n|---|---|\n| 1 | 2 |', { table: false });
    expect(blocks.some((b) => b.type === 'table')).toBe(false);
    expect(((blocks[0]!.elements as Json[])[0] as Json).type).toBe('rich_text_preformatted');
  });

  test('a monospace table whose first line is longer than the budget is still cut to it', () => {
    const header = Array.from({ length: 21 }, (_, i) => `column_${i}_${'h'.repeat(30)}`);
    const md = `| ${header.join(' | ')} |\n|${'---|'.repeat(21)}\n| ${header.map(() => 'v').join(' | ')} |`;
    const out = render(md, { maxChars: 100 });
    expect(out.truncated).toBe(true);
    const text = ((((out.blocks[0]!.elements as Json[])[0] as Json).elements as Json[])[0] as Json).text as string;
    expect(text.length).toBeLessThanOrEqual(102);
  });

});

// ── Rules and images ─────────────────────────────────────────────────────────

describe('link destinations in angle brackets', () => {
  test('[Docs](<https://…>) is a link to the URL inside the brackets', () => {
    const els = (((render('[Docs](<https://example.com/docs>)').blocks[0]!.elements as Json[])[0] as Json).elements as Json[]);
    expect(els).toEqual([{ type: 'link', url: 'https://example.com/docs', text: 'Docs' }]);
  });

  test('an unlabeled link longer than a block does not throw', () => {
    const url = `https://example.com/${'a'.repeat(3010)}`;
    expect(() => render(`<${url}>`)).not.toThrow();
  });
});

describe('council round 1 fixes', () => {
  test('a second table keeps long cells whole', () => {
    const cell = 'runs only after approval from the on-call owner';
    const md = `| a |\n|---|\n| 1 |\n\n| Step | Rule |\n|---|---|\n| deploy | ${cell} |`;
    expect(JSON.stringify(render(md).blocks)).toContain(cell);
  });

  test('a table inside a list item reads as aligned code text, not raw pipes', () => {
    const json = JSON.stringify(render('- item\n\n  | a | b |\n  |---|---|\n  | 1 | 2 |').blocks);
    expect(json).not.toContain('|---|');
    expect(json).toContain('"code":true');
  });

  test('a nested list inside a quote keeps its child items', () => {
    const json = JSON.stringify(render('> - parent\n>   - child one\n>   - child two').blocks);
    expect(json).toContain('child one');
    expect(json).toContain('child two');
  });
});

describe('council round 2 fixes', () => {
  test('text after a nested list stays below it', () => {
    const json = JSON.stringify(render('1. Run smoke checks\n   - api\n   - web\n\n   Deploy only if they pass.').blocks);
    expect(json.indexOf('Run smoke checks')).toBeLessThan(json.indexOf('api'));
    expect(json.indexOf('web')).toBeLessThan(json.indexOf('Deploy only if they pass'));
  });

  test('deep > runs inside fenced code are kept as written', () => {
    const code = '>'.repeat(12) + ' quoted';
    expect(JSON.stringify(render('```\n' + code + '\n```').blocks)).toContain(code);
  });

  test('an image with an angle-bracket destination keeps its URL', () => {
    expect(render('![chart](<https://example.com/chart.png>)').blocks[0]).toMatchObject({ type: 'image', image_url: 'https://example.com/chart.png' });
  });
});

describe('dividers', () => {
  test('--- between content is a divider; none lead, trail or repeat', () => {
    const { blocks } = render('---\n\nfoo\n\n---\n\n---\n\n***\n\nbar\n\n---');
    expect(blocks.map((b) => b.type)).toEqual(['rich_text', 'divider', 'rich_text']);
  });

  test('an answer of only rules renders nothing', () => {
    expect(render('---\n\n---').blocks).toEqual([]);
  });
});

describe('images', () => {
  test('an https image alone in its paragraph is an image block', () => {
    expect(render('![chart](https://x.com/c.png)').blocks).toEqual([
      { type: 'image', image_url: 'https://x.com/c.png', alt_text: 'chart' },
    ]);
  });

  test('an image with no alt text gets "Image"', () => {
    expect(only('![](https://x.com/c.png)')).toEqual({ type: 'image', image_url: 'https://x.com/c.png', alt_text: 'Image' });
  });

  test('an http image is a link, not an image block', () => {
    expect(sectionOf('![chart](http://x.com/c.png)')).toEqual([{ type: 'link', url: 'http://x.com/c.png', text: 'chart' }]);
  });

  test('images: false renders the image as a link', () => {
    expect(sectionOf('![chart](https://x.com/c.png)', { images: false })).toEqual([
      { type: 'link', url: 'https://x.com/c.png', text: 'chart' },
    ]);
  });

  test('an inline image is a link inside the paragraph', () => {
    expect(sectionOf('see ![i](https://x.com/b.png) here')).toEqual([
      t('see '),
      { type: 'link', url: 'https://x.com/b.png', text: 'i' },
      t(' here'),
    ]);
  });

  test('an image between paragraphs splits them', () => {
    expect(render('before\n\n![c](https://x.com/c.png)\n\nafter').blocks.map((b) => b.type)).toEqual(['rich_text', 'image', 'rich_text']);
  });
});

// ── Budgets ──────────────────────────────────────────────────────────────────

describe('budgets', () => {
  test('maxBlocks caps the block count and sets truncated', () => {
    const out = render('# A\n\n# B\n\n# C', { maxBlocks: 2 });
    expect(out.blocks.map((b) => (b.text as Json).text)).toEqual(['A', 'B']);
    expect(out.truncated).toBe(true);
  });

  test('content that fits maxBlocks exactly is not truncated', () => {
    const out = render('# A\n\n# B', { maxBlocks: 2 });
    expect(out.truncated).toBe(false);
  });

  test('maxChars cuts text at a word with an ellipsis and sets truncated', () => {
    const out = render('hello world this is long', { maxChars: 15 });
    expect(out.truncated).toBe(true);
    expect(((out.blocks[0]!.elements as Json[])[0] as Json).elements).toEqual([t('hello world…')]);
  });

  test('a long run of paragraphs splits into blocks of at most 3,000 characters', () => {
    const para = 'word '.repeat(200).trim();
    const out = render(Array.from({ length: 8 }, () => para).join('\n\n'));
    expect(out.blocks.length).toBeGreaterThan(1);
    for (const b of out.blocks) {
      const chars = (((b.elements as Json[])[0] as Json).elements as Json[]).reduce((n, e) => n + ((e.text as string) ?? '').length, 0);
      expect(chars).toBeLessThanOrEqual(3000);
    }
  });

  test('one paragraph longer than a block is cut hard at spaces', () => {
    const out = render('word '.repeat(1500));
    expect(out.blocks.length).toBeGreaterThan(1);
    expect(out.truncated).toBe(false);
  });

  test('styled runs that serialize past the JSON cap are cut and mark the answer truncated', () => {
    const out = render('*a* '.repeat(5000));
    expect(out.truncated).toBe(true);
    expect(out.blocks.length).toBeGreaterThan(0);
    expect(JSON.stringify(out.blocks).length).toBeLessThanOrEqual(SLACK_LIMITS.blocksJson - 20_000);
  });

  test('a table of styled cells past the JSON cap keeps its header and the rows that fit', () => {
    const row = `| ${Array.from({ length: 20 }, () => '**b**').join(' | ')} |`;
    const md = `| ${Array.from({ length: 20 }, (_, i) => `h${i}`).join(' | ')} |\n|${'---|'.repeat(20)}\n${Array.from({ length: 99 }, () => row).join('\n')}`;
    const out = render(md);
    expect(out.truncated).toBe(true);
    expect(out.blocks[0]!.type).toBe('table');
    const rows = out.blocks[0]!.rows as Json[][];
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.length).toBeLessThan(100);
  });

  test('the default budget is 12,000 characters', () => {
    const out = render('x '.repeat(20_000));
    expect(out.truncated).toBe(true);
    const chars = out.blocks.reduce(
      (n, b) => n + (((b.elements as Json[])[0] as Json).elements as Json[]).reduce((m, e) => m + ((e.text as string) ?? '').length, 0),
      0,
    );
    expect(chars).toBeLessThanOrEqual(12_001);
  });
});

// ── Adversarial ──────────────────────────────────────────────────────────────

describe('adversarial input', () => {
  const big = 200_000;
  const cases: Record<string, string> = {
    brackets: `${'['.repeat(big / 2)}${']'.repeat(big / 2)}`,
    asterisks: '*a'.repeat(big / 2),
    'less-than': '<'.repeat(big),
    'unclosed url tokens': '<https://'.repeat(big / 9),
    'unclosed date tokens': '<!date^'.repeat(big / 7),
    'unclosed mentions': '<@U'.repeat(big / 3),
    mixed: '[*<_'.repeat(big / 4),
    'colon runs': ':a'.repeat(big / 2),
    underscores: '_a'.repeat(big / 2),
    'backticks': '`a'.repeat(big / 2),
    'nested quote markers': '> '.repeat(big / 2),
    'nested list markers': '1. '.repeat(big / 3),
    'nested bullets and quotes': '- > '.repeat(big / 4),
    'nested emphasis': `${'*_'.repeat(big / 4)}x${'_*'.repeat(big / 4)}`,
    'blank lines': `${'\n'.repeat(big)}x`,
    'pipes': `| ${'a | '.repeat(big / 4)}`,
  };
  for (const [name, input] of Object.entries(cases)) {
    test(`200 KB of ${name} renders in under 1 s within budget`, () => {
      const started = performance.now();
      const out = render(input);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(out.blocks.length).toBeLessThanOrEqual(SLACK_LIMITS.messageBlocks);
    });
  }

  test('a cut source marks the answer truncated', () => {
    expect(render('word '.repeat(10_000)).truncated).toBe(true);
  });

  test('nesting past 8 levels on one line is flattened, the text survives', () => {
    const out = render(`${'> '.repeat(40)}deep`);
    expect(JSON.stringify(out.blocks)).toContain('deep');
  });

});

