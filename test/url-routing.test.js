import { describe, expect, test } from 'bun:test';
const {
  decideUrlRoute,
  parseEmbeddedWebpageTarget,
  resolveUrlTarget,
  rewriteMarkdownUrls,
} = require('../public/url-routing.js');

describe('smart URL routing', () => {
  const cases = [
    ['https://example.com/doc.md', '', 'direct'],
    ['https://example.com/report.PDF?download=1', '', 'direct'],
    ['https://raw.githubusercontent.com/org/repo/main/README', '', 'direct'],
    ['https://github.com/org/repo/blob/main/README.md', '', 'direct'],
    ['https://example.com/essay', 'text/html; charset=utf-8', 'webpage'],
    ['https://example.com/essay', 'text/markdown', 'direct'],
    ['https://example.com/download', 'application/pdf', 'direct'],
    ['https://example.com/essay', '', 'probe'],
    ['https://example.com/page.html', '', 'probe'],
    ['https://example.com/page.html', 'text/html', 'webpage'],
    ['https://example.com/page.htm', 'text/html; charset=utf-8', 'webpage'],
    ['https://example.com/page.xhtml', 'application/html', 'webpage'],
    ['https://example.com/page.html', 'application/pdf', 'direct'],
  ];

  for (const [url, contentType, expected] of cases) {
    test(`${url} + ${contentType || '(unknown)'} -> ${expected}`, () => {
      expect(decideUrlRoute(url, contentType)).toBe(expected);
    });
  }
});

describe('RFC 3986 URL resolution', () => {
  const base = 'https://www.thecontrarian.in/essay/ayodhya/';

  test('resolves root-relative URL against origin (Ayodhya named case)', () => {
    expect(resolveUrlTarget('/library/originals/Ayodhya-TIME/MS202401-Ayodhya0658.jpg', base))
      .toBe('https://www.thecontrarian.in/library/originals/Ayodhya-TIME/MS202401-Ayodhya0658.jpg');
  });

  test('resolves document-relative URL against page directory', () => {
    expect(resolveUrlTarget('images/photo.jpg', base))
      .toBe('https://www.thecontrarian.in/essay/ayodhya/images/photo.jpg');
  });

  test('resolves protocol-relative targets against the base scheme', () => {
    expect(resolveUrlTarget('//cdn.example.com/x.jpg', base))
      .toBe('https://cdn.example.com/x.jpg');
    expect(resolveUrlTarget('//cdn.example.com/x.jpg', 'http://insecure.example/a'))
      .toBe('http://cdn.example.com/x.jpg');
  });

  for (const target of [
    'https://cdn.example.com/x.jpg',
    'data:image/png;base64,ABC',
    'mailto:hello@example.com',
    '#section',
  ]) {
    test(`preserves ${target}`, () => {
      expect(resolveUrlTarget(target, base)).toBe(target);
    });
  }
});

describe('embedded webpage target parsing', () => {
  const cases = [
    [
      { pathname: '/scroll.in/article/1097662/test', search: '', hash: '' },
      'https://scroll.in/article/1097662/test',
    ],
    [
      { pathname: '/www.example.com/path', search: '', hash: '' },
      'https://www.example.com/path',
    ],
    [
      { pathname: '/example.com', search: '', hash: '' },
      'https://example.com/',
    ],
    [
      { pathname: '/https:/example.com/x', search: '', hash: '' },
      'https://example.com/x',
    ],
    [
      { pathname: '/http:/example.com/x', search: '', hash: '' },
      'http://example.com/x',
    ],
    [
      { pathname: '/HTTPS:/EXAMPLE.COM/X', search: '', hash: '' },
      'https://example.com/X',
    ],
    [
      {
        pathname: '/example.com/search',
        search: '?q=india+democracy&s=1&s=2&appsurface=1',
        hash: '#frag',
      },
      'https://example.com/search?q=india+democracy&s=1&s=2&appsurface=1#frag',
    ],
    [
      { pathname: '/example.com:8443/path', search: '', hash: '' },
      'https://example.com:8443/path',
    ],
    [
      // Recursive FlatWrite hosts are ordinary dotted hosts here; the
      // endpoint owns the SELF_TARGET rejection.
      { pathname: '/flatwrite.md/article/123', search: '', hash: '' },
      'https://flatwrite.md/article/123',
    ],
    [
      { pathname: '/www.flatwrite.md/article/123', search: '', hash: '' },
      'https://www.flatwrite.md/article/123',
    ],
  ];

  for (const [parts, expected] of cases) {
    test(`${parts.pathname}${parts.search || ''}${parts.hash || ''} -> ${expected}`, () => {
      expect(parseEmbeddedWebpageTarget(parts)).toBe(expected);
    });
  }

  test('preserves encoded path bytes without double-unescaping', () => {
    expect(parseEmbeddedWebpageTarget({
      pathname: '/example.com/a%2Fb/c%3Fd/e%23f',
      search: '?q=a%20b%26c=d',
      hash: '#section%20x',
    })).toBe('https://example.com/a%2Fb/c%3Fd/e%23f?q=a%20b%26c=d#section%20x');
  });

  test('keeps percent-encoded UTF-8 path bytes intact', () => {
    expect(parseEmbeddedWebpageTarget({
      pathname: '/example.com/caf%C3%A9/%E2%9C%93',
      search: '',
      hash: '',
    })).toBe('https://example.com/caf%C3%A9/%E2%9C%93');
  });

  const rejects = [
    '/',
    '',
    '/api/fetch-webpage',
    '/api',
    '/vendor/readability-0.6.0/Readability.js',
    '/index.html',
    '/styles.css',
    '/missing.js',
    '/foo.css/bar',
    '/foo.json',
    '/foo.png',
    '/example/path',
    '/localhost:3000/admin',
    '/http://',
    '/https:/',
    '/://example.com',
    '/example.com:abc/path',
    '/exa%20mple.com/path',
  ];

  for (const pathname of rejects) {
    test(`rejects ${pathname || '(empty)'}`, () => {
      expect(parseEmbeddedWebpageTarget({ pathname, search: '', hash: '' })).toBeNull();
    });
  }
});

describe('imported Markdown title normalization', () => {
  const { ensureMarkdownH1 } = require('../public/url-routing.js');

  test('adds an h1 after frontmatter when markdown.new only supplies title metadata', () => {
    const markdown = '---\ntitle: Metadata title\n---\n\nBody';
    expect(ensureMarkdownH1(markdown, 'Ayodhya: Myth Under Construction'))
      .toBe('---\ntitle: Metadata title\n---\n\n# Ayodhya: Myth Under Construction\n\nBody');
  });

  test('does not duplicate an existing h1', () => {
    const markdown = '# Existing title\n\nBody';
    expect(ensureMarkdownH1(markdown, 'Fallback title')).toBe(markdown);
  });
});

describe('markdown source URL rewriting', () => {
  const base = 'https://www.thecontrarian.in/essay/ayodhya/';

  test('rewrites image and link targets while preserving titles', () => {
    const markdown = [
      '![Ayodhya](/library/originals/Ayodhya-TIME/MS202401-Ayodhya0658.jpg "Photo")',
      '[Notes](notes/report.md)',
    ].join('\n');
    const rewritten = rewriteMarkdownUrls(markdown, base);
    expect(rewritten).toContain('](https://www.thecontrarian.in/library/originals/Ayodhya-TIME/MS202401-Ayodhya0658.jpg "Photo")');
    expect(rewritten).toContain('](https://www.thecontrarian.in/essay/ayodhya/notes/report.md)');
  });

  test('preserves data, mailto, fragment, and absolute targets', () => {
    const targets = [
      'data:image/png;base64,ABC',
      'mailto:hello@example.com',
      '#section',
      'https://cdn.example.com/a.jpg',
    ];
    const markdown = targets.map((target, index) => `[L${index}](${target})`).join('\n');
    expect(rewriteMarkdownUrls(markdown, base)).toBe(markdown);
  });

  test('resolves protocol-relative link targets against the base scheme', () => {
    expect(rewriteMarkdownUrls('[img](//cdn.example.com/a.jpg)', base))
      .toBe('[img](https://cdn.example.com/a.jpg)');
  });
});

describe('markdown scanner hardening', () => {
  const { rewriteMarkdownUrls, ensureMarkdownH1 } = require('../public/url-routing.js');
  const base = 'https://www.thecontrarian.in/essay/ayodhya/';

  test('does not rewrite destinations inside fenced code blocks', () => {
    const md = [
      'Before [a](./x)',
      '```markdown',
      '[inside](./code-path)',
      '```',
      'After [b](./y)',
    ].join('\n');
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('[inside](./code-path)');
    expect(out).toContain('[a](https://www.thecontrarian.in/essay/ayodhya/x)');
    expect(out).toContain('[b](https://www.thecontrarian.in/essay/ayodhya/y)');
  });

  test('does not rewrite destinations inside inline code spans', () => {
    const md = 'Use `[a](./literal)` for syntax, and [real](./page) for links.';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('`[a](./literal)`');
    expect(out).toContain('[real](https://www.thecontrarian.in/essay/ayodhya/page)');
  });

  test('does not rewrite destinations inside YAML frontmatter', () => {
    const md = '---\nlink: [fm](./meta)\n---\n\nBody [ok](./page)';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('link: [fm](./meta)');
    expect(out).toContain('[ok](https://www.thecontrarian.in/essay/ayodhya/page)');
  });

  test('does not rewrite destinations inside indented code blocks', () => {
    const md = 'Para\n\n    [code](./indented)\n\n[real](./page)';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('[code](./indented)');
    expect(out).toContain('[real](https://www.thecontrarian.in/essay/ayodhya/page)');
  });

  test('rewrites reference-style link definitions', () => {
    const md = 'See [docs][d] and [ext][e].\n\n[d]: ./guide "Guide"\n[e]: https://other.example/x';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('[d]: https://www.thecontrarian.in/essay/ayodhya/guide "Guide"');
    expect(out).toContain('[e]: https://other.example/x');
    expect(out).toContain('[docs][d]');
  });

  test('rewrites angle-bracket destinations and preserves titles', () => {
    const md = '[a](<./my file.md> "A title") and ![i](img/pic.png)';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('[a](<https://www.thecontrarian.in/essay/ayodhya/my%20file.md> "A title")');
    expect(out).toContain('![i](https://www.thecontrarian.in/essay/ayodhya/img/pic.png)');
  });

  test('handles balanced parentheses inside destinations', () => {
    const md = '[wiki](./Foo_(bar))';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('[wiki](https://www.thecontrarian.in/essay/ayodhya/Foo_(bar))');
  });

  test('leaves ambiguous constructs unchanged rather than corrupting them', () => {
    const md = '[unclosed](./nope\n\n[not a link] (./spaced)';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toBe(md);
  });

  test('ensureMarkdownH1 ignores # lines inside fenced code', () => {
    const md = '```\n# not a heading\n```\n\nBody text';
    expect(ensureMarkdownH1(md, 'Real Title')).toBe('# Real Title\n\n```\n# not a heading\n```\n\nBody text');
  });

  test('ensureMarkdownH1 detects setext H1 outside code', () => {
    const md = 'Existing Title\n==============\n\nBody';
    expect(ensureMarkdownH1(md, 'Fallback')).toBe(md);
  });

  test('ensureMarkdownH1 neutralizes markdown metacharacters in titles', () => {
    const md = 'Body';
    const out = ensureMarkdownH1(md, 'Click [here](https://evil.example) <b>now</b>');
    expect(out.startsWith('# Click \\[here\\]')).toBe(true);
    expect(out).not.toContain('[here](https://evil.example)');
    expect(out).not.toContain('<b>');
  });

  test('ensureMarkdownH1 strips control characters from titles', () => {
    const out = ensureMarkdownH1('Body', 'Line1\nLine2\tTabbed');
    expect(out).toBe('# Line1 Line2 Tabbed\n\nBody');
  });

  test('rewrites valid links whose labels or titles contain inline code text', () => {
    const md = '[use `code`](dest/page) and [x](dest/page "title with `code` inside")';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('[use `code`](https://www.thecontrarian.in/essay/ayodhya/dest/page)');
    expect(out).toContain('[x](https://www.thecontrarian.in/essay/ayodhya/dest/page "title with `code` inside")');
  });

  test('rewrites reference destinations when titles contain inline code text', () => {
    const md = '[label][ref]\n\n[ref]: dest/page "title with `code` inside"';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('[ref]: https://www.thecontrarian.in/essay/ayodhya/dest/page "title with `code` inside"');
  });


  test('rewrites reference destinations when labels contain inline code text', () => {
    const md = '[label][ref `code`]\n\n[ref `code`]: dest/page';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('[ref `code`]: https://www.thecontrarian.in/essay/ayodhya/dest/page');
  });

  test('still does not rewrite a link construct inside an inline code span', () => {
    const md = '`[code](dest/page)` and [real](dest/page)';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('`[code](dest/page)`');
    expect(out).toContain('[real](https://www.thecontrarian.in/essay/ayodhya/dest/page)');
  });

  test('bounds aggregate scanning work for repeated malformed destinations', () => {
    const hostile = '[a]('.repeat(8000);
    const started = Date.now();
    expect(rewriteMarkdownUrls(hostile, base)).toBe(hostile);
    expect(Date.now() - started).toBeLessThan(500);
  });

  test('inline-code masking stays linear for dense unmatched backtick runs', () => {
    const parts = [];
    for (let run = 1; run <= 2400; run++) parts.push('`'.repeat(run) + 'x');
    const hostile = parts.join('');
    const started = Date.now();
    expect(rewriteMarkdownUrls(hostile, base)).toBe(hostile);
    expect(Date.now() - started).toBeLessThan(500);
  });

  test('inline code spans are not truncated by the former closing-search cap', () => {
    const md = '`' + 'x'.repeat(270000) + '[inside](./code)`\n[real](./page)';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('[inside](./code)');
    expect(out).toContain('[real](https://www.thecontrarian.in/essay/ayodhya/page)');
  });

  test('closing a mixed-length outer span invalidates nested unmatched openers', () => {
    const md = '`a `` [inside](./code) ` [outside](./page) `` [tail](./tail)';
    const out = rewriteMarkdownUrls(md, base);
    expect(out).toContain('[inside](./code)');
    expect(out).toContain('[outside](https://www.thecontrarian.in/essay/ayodhya/page)');
    expect(out).toContain('[tail](https://www.thecontrarian.in/essay/ayodhya/tail)');
  });

});
