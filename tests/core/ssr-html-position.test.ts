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

  it("skip a `>` inside a quoted attribute value, and handle unquoted ones", () => {
    expect(markSafePoints(`<p title="a > b" data-x='c > d'>x</p><a href=y>z</a>`)).toBe(
      `|<p title="a > b" data-x='c > d'>|x</p>|<a href=y>|z</a>|`
    );
  });

  it("skip raw text up to its end tag, whatever case or trailing space it has", () => {
    expect(markSafePoints(`<script>if (a<b) x = "</p>";</script ><TITLE>a</b></TiTlE>`)).toBe(
      `|<script>if (a<b) x = "</p>";</script >|<TITLE>a</b></TiTlE>|`
    );
    expect(markSafePoints(`<style>p > a {}</style><textarea><p></textarea>`)).toBe(
      `|<style>p > a {}</style>|<textarea><p></textarea>|`
    );
  });

  it("skip the inside of template, svg, and math", () => {
    expect(markSafePoints(`<template id="B:0"><p>a</p></template><svg><path/></svg>`)).toBe(
      `|<template id="B:0"><p>a</p></template>|<svg><path/></svg>|`
    );
    expect(
      markSafePoints(`<math><mi>x</mi></math><svg/><svg><svg></svg><title>t</title></svg>`)
    ).toBe(`|<math><mi>x</mi></math>|<svg/>|<svg><svg></svg><title>t</title></svg>|`);
  });

  it("skip comments up to `-->`, including abrupt ones", () => {
    expect(markSafePoints(`<!-- a > b -- c --><!--><!--->x<!>`)).toBe(
      `|<!-- a > b -- c -->|<!-->|<!--->|x<!>|`
    );
  });

  it("are not after a `</>`, which the parser drops so that the text stays one node", () => {
    expect(markSafePoints(`<b>a</>b</b>`)).toBe(`|<b>|a</>b</b>|`);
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
