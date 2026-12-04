import { describe, expect, it } from "vite-plus/test";

import { trackHtml } from "../../src/core/html-position.ts";

const encoder = new TextEncoder();

function markSafePoints(html: string): string {
  const bytes = encoder.encode(html);
  const position = trackHtml();
  let marked = "";

  for (let index = 0; index <= bytes.length; index += 1) {
    if (position.toSafePoint(bytes.subarray(index, index), 0) === 0) {
      marked += "|";
    }

    marked += html.charAt(index);
    position.read(bytes.subarray(index, index + 1), 0);
  }

  return marked;
}

describe("the points where a script can go", () => {
  it("are after tags, comments, and the doctype, and not inside text", () => {
    expect(markSafePoints("<!DOCTYPE html><p>Do Laundry</p><!--$--><br/>")).toBe(
      "|<!DOCTYPE html>|<p>|Do Laundry</p>|<!--$-->|<br/>|"
    );
  });

  it("are not after a `>` in text", () => {
    expect(markSafePoints(`<p>1 a>2</p>`)).toBe(`|<p>|1 a>2</p>|`);
  });

  it("are after tags whose names start with an ASCII letter in either case", () => {
    expect(markSafePoints(`<A>a<Z>z<z>`)).toBe(`|<A>|a<Z>|z<z>|`);
    expect(markSafePoints(`a<{>b<1>c`)).toBe(`|a<{>b<1>c`);
    expect(markSafePoints(`a<<p>b`)).toBe(`|a<<p>|b`);
  });

  it("end a tag name at HTML whitespace or a slash", () => {
    expect(markSafePoints(`<p\ttitle="a>b">x`)).toBe(`|<p\ttitle="a>b">|x`);
    expect(markSafePoints(`<p\ntitle="a>b">x`)).toBe(`|<p\ntitle="a>b">|x`);
    expect(markSafePoints(`<p\ftitle="a>b">x`)).toBe(`|<p\ftitle="a>b">|x`);
    expect(markSafePoints(`<p\rtitle="a>b">x`)).toBe(`|<p\rtitle="a>b">|x`);
    expect(markSafePoints(`<p/title="a>b">x`)).toBe(`|<p/title="a>b">|x`);
  });

  it("skip a `>` inside a quoted attribute value, and handle unquoted ones", () => {
    expect(markSafePoints(`<p title="a > b" data-x='c > d'>x</p><a href=y>z</a>`)).toBe(
      `|<p title="a > b" data-x='c > d'>|x</p>|<a href=y>|z</a>|`
    );
    expect(markSafePoints(`<a href=yz>x`)).toBe(`|<a href=yz>|x`);
    expect(markSafePoints(`<a href=y title="b>c">x`)).toBe(`|<a href=y title="b>c">|x`);
  });

  it("read quotes and `=` inside an unquoted value as part of the value", () => {
    expect(markSafePoints(`<p a=b"c>d">x`)).toBe(`|<p a=b"c>|d">x`);
    expect(markSafePoints(`<p a=bc="d>e">x`)).toBe(`|<p a=bc="d>|e">x`);
  });

  it("skip whitespace before an attribute value, and close a tag whose value is missing", () => {
    expect(markSafePoints(`<p a= "b>c">x`)).toBe(`|<p a= "b>c">|x`);
    expect(markSafePoints(`<p a=>x`)).toBe(`|<p a=>|x`);
  });

  it("skip raw text up to its end tag, whatever case or trailing space it has", () => {
    expect(markSafePoints(`<script>if (a<b) x = "</p>";</script ><TITLE>a</b></TiTlE>`)).toBe(
      `|<script>if (a<b) x = "</p>";</script >|<TITLE>a</b></TiTlE>|`
    );
    expect(markSafePoints(`<style>p > a {}</style><textarea><p></textarea>`)).toBe(
      `|<style>p > a {}</style>|<textarea><p></textarea>|`
    );
    expect(markSafePoints(`<script></script/>x`)).toBe(`|<script></script/>|x`);
    expect(markSafePoints(`<textareax><p>`)).toBe(`|<textareax>|<p>|`);
  });

  it("skip raw text past anything that only looks like its end tag", () => {
    expect(markSafePoints(`<script>a</scripts>b</script>c`)).toBe(
      `|<script>a</scripts>b</script>|c`
    );
    expect(markSafePoints(`<script>a/script>b</script>c`)).toBe(`|<script>a/script>b</script>|c`);
    expect(markSafePoints(`<script><</script>x`)).toBe(`|<script><</script>|x`);
  });

  it("skip the inside of template, svg, and math", () => {
    expect(markSafePoints(`<template id="B:0"><p>a</p></template><svg><path/></svg>`)).toBe(
      `|<template id="B:0"><p>a</p></template>|<svg><path/></svg>|`
    );
    expect(
      markSafePoints(`<math><mi>x</mi></math><svg/><svg><svg></svg><title>t</title></svg>`)
    ).toBe(`|<math><mi>x</mi></math>|<svg/>|<svg><svg></svg><title>t</title></svg>|`);
    expect(markSafePoints(`<template><!--x--></template><svg><!--y--></svg>`)).toBe(
      `|<template><!--x--></template>|<svg><!--y--></svg>|`
    );
  });

  it("treat svg as self-closing only for a slash outside an attribute value", () => {
    expect(markSafePoints(`<svg a/><p>`)).toBe(`|<svg a/>|<p>|`);
    expect(markSafePoints(`<svg ><g></g></svg><p>`)).toBe(`|<svg ><g></g></svg>|<p>|`);
    expect(markSafePoints(`<svg a=b/><g/></svg><p>`)).toBe(`|<svg a=b/><g/></svg>|<p>|`);
  });

  it("read title inside svg as an element, not as raw text", () => {
    expect(markSafePoints(`<svg><title></svg><p>x`)).toBe(`|<svg><title></svg>|<p>|x`);
  });

  it("ignore end tags of a template, svg, or math that is not open", () => {
    expect(markSafePoints(`</template><p></svg><i></math><b>`)).toBe(
      `|</template>|<p>|</svg>|<i>|</math>|<b>|`
    );
  });

  it("skip comments up to `-->`, including abrupt ones", () => {
    expect(markSafePoints(`<!-- a > b -- c --><!--><!--->x<!>`)).toBe(
      `|<!-- a > b -- c -->|<!-->|<!--->|x<!>|`
    );
  });

  it("are after bogus comments, which end at the first `>`", () => {
    expect(markSafePoints(`<?xml version="1.0"?><p>`)).toBe(`|<?xml version="1.0"?>|<p>|`);
    expect(markSafePoints(`<!->x`)).toBe(`|<!->|x`);
    expect(markSafePoints(`<!-ab>c-->`)).toBe(`|<!-ab>|c-->`);
    expect(markSafePoints(`a</1>b`)).toBe(`|a</1>|b`);
  });

  it("are not after a `</>`, which the parser drops so that the text stays one node", () => {
    expect(markSafePoints(`<b>a</>b</b>`)).toBe(`|<b>|a</>b</b>|`);
    expect(markSafePoints(`a</> b>c`)).toBe(`|a</> b>c`);
  });

  it("stop at the first safe point, and find it across chunks", () => {
    const position = trackHtml();
    position.read(encoder.encode("<p>x</p><div"), 0);
    const rest = encoder.encode(` id="a>">y</div>`);

    expect(position.toSafePoint(rest, 0)).toBe(` id="a>">`.length);
    expect(position.toSafePoint(rest, ` id="a>">`.length)).toBe(` id="a>">`.length);
  });

  it("reports where `</head>` starts", () => {
    const position = trackHtml();
    const html = `<html><head><script>"</head>"</script><title>Todos</title></head><body>`;
    position.read(encoder.encode(html), 0);

    expect(position.headCloseOffset()).toBe(html.indexOf("</head><body>"));
  });
});
