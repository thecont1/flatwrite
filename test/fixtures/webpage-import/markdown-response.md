---
title: Native Markdown Fixture
source: https://fixture.example/native.md
---

This native Markdown document intentionally has no real H1 heading.

```md
# This is a fake heading inside fenced code
[not a link](https://example.com/not-code)
```

Inline code `[also not a link](https://example.com/not-inline)` must remain untouched.

A relative link [guide](docs/guide.md) and an image ![diagram](images/diagram.png "Diagram") need rewriting.

Reference links stay intact:

[reference link][ref]

[ref]: https://example.com/reference "Reference title"

Final paragraph gives the passthrough document coherent body text.
