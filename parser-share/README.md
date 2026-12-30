# @rss/feed-parser

A standalone TypeScript package for parsing RSS 2.0, Atom, and RSS 1.0 XML feeds.
It includes its finite-state-machine implementation and has no runtime dependencies.
This folder is independent of the RSS reader's core parser (`src/parser.ts` and
`src/parser/`) and can be copied or packaged without taking the application source.

## Install

After publishing the package:

```sh
npm install @rss/feed-parser
```

To share it without publishing, run this in the package folder:

```sh
npm pack
```

Then install the generated `rss-feed-parser-1.0.0.tgz` in another project:

```sh
npm install ../rss-feed-parser-1.0.0.tgz
```

For local development, install the package's development dependencies and run
its tests:

```sh
npm install
npm test
```

## Use

```ts
import { normalizeNewsItem, parseXmlFeed } from "@rss/feed-parser";

const result = parseXmlFeed(xmlString);

if (!result.success) {
  console.error(result.error.code, result.error.message);
} else {
  const feed = result.data;
  const articles = feed.items.map((item) => normalizeNewsItem(item, feed.format));
  console.log(feed.title, articles);
}
```

`parseXmlFeed()` accepts XML text and returns a typed `Result`. `normalizeNewsItem()` maps an
item's XML fields into a common `NewsItem` shape. The package does not fetch feed
URLs; provide the XML string from your own HTTP or file-reading code.

## Development

- `parser/` contains the parser, token validation, and article normalization.
- `fsm/src/` contains the table-driven FSM included in the package.
- `xmlLexerTransitionTable.ts` and `feedBuilderTransitionTable.ts` define the parser's state transitions.
- `npm run build` emits JavaScript and TypeScript declarations in `dist/`.
- `npm test` builds and runs the parser and FSM tests.

The package intentionally has no runtime dependency on this repository or on
`@rss/fsm`; its FSM source is compiled into the package. The parser is a focused
feed parser, not a general-purpose XML implementation.
